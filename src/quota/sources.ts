import { createHash } from "node:crypto";
import { once } from "node:events";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { CODEX, CODEX_BASE, online, permits, type QuotaGuard } from "../access.ts";
import { parseQuota } from "./data.ts";

const MAX_BODY = 256 * 1024;

export type Failure = "login" | "unsupported" | "offline" | "timeout" | "network" | "invalid" | "changed" | "rate" | "service" | "http" | "empty";

// Only these fixed codes and numeric HTTP metadata may cross the transport boundary.
export class SourceError extends Error {
	code: Failure;
	retryAt: number;
	status?: number;
	absolute: boolean;
	constructor(code: Failure, retryAt = 0, status?: number, absolute = false) {
		super(code);
		this.name = "SourceError";
		this.code = code;
		this.retryAt = retryAt;
		this.absolute = absolute;
		if (status !== undefined) this.status = status;
	}
}

function checkSignal(signal: AbortSignal) {
	if (!signal.aborted) return;
	const reason = signal.reason;
	const timeout = reason instanceof SourceError ? reason.code === "timeout" :
		reason instanceof Error && reason.name === "TimeoutError";
	throw new SourceError(timeout ? "timeout" : "network");
}

function checkLocal(signal: AbortSignal) {
	checkSignal(signal);
	if (!online()) throw new SourceError("offline");
}

function retryTime(header: string | null): number {
	let value = header?.trim();
	if (!value) return 0;
	if (/^\d+$/.test(value)) {
		const at = Date.now() + Number(value) * 1000;
		// An unrepresentable delay must not turn into an immediate retry.
		return Number.isSafeInteger(at) ? at : Infinity;
	}
	const rfc850 = /^([a-z]+, \d\d-[a-z]{3}-)(\d\d)( \d\d:\d\d:\d\d GMT)$/i.exec(value);
	if (rfc850) {
		const horizon = new Date(Date.now());
		horizon.setUTCFullYear(horizon.getUTCFullYear() + 50);
		let year = Math.floor(horizon.getUTCFullYear() / 100) * 100 + Number(rfc850[2]);
		if (Date.parse(`${rfc850[1]}${year}${rfc850[3]}`) > horizon.getTime()) year -= 100;
		value = `${rfc850[1]}${year}${rfc850[3]}`;
	} else if (/^[a-z]{3} [a-z]{3} [ \d]\d \d\d:\d\d:\d\d \d{4}$/i.test(value)) {
		value += " GMT"; // The obsolete asctime format has an implicit GMT zone.
	} else if (!/^[a-z]{3}, \d\d [a-z]{3} \d{4} \d\d:\d\d:\d\d GMT$/i.test(value)) {
		return 0;
	}
	const at = Date.parse(value);
	return Number.isFinite(at) ? at : 0;
}

async function readJson(response: Response, signal: AbortSignal): Promise<unknown> {
	const body = response.body;
	if (Number(response.headers.get("content-length")) > MAX_BODY) {
		void body?.cancel().catch(() => {});
		throw new SourceError("invalid");
	}
	if (!body) throw new SourceError("empty");
	if (body.locked) throw new SourceError("invalid");
	const reader = body.getReader();
	const cancel = () => { void reader.cancel().catch(() => {}); };
	signal.addEventListener("abort", cancel, { once: true });
	try {
		const decoder = new TextDecoder("utf-8", { fatal: true });
		let text = "";
		let size = 0;
		for (;;) {
			const part = await reader.read().catch(() => {
				checkSignal(signal);
				throw new SourceError("network");
			});
			checkSignal(signal);
			if (part.done) break;
			size += part.value.byteLength;
			if (size > MAX_BODY) throw new SourceError("invalid");
			text += decoder.decode(part.value, { stream: true });
		}
		if (!size) throw new SourceError("empty");
		return JSON.parse(text + decoder.decode());
	} catch (error) {
		if (error instanceof SourceError) throw error;
		throw new SourceError("invalid");
	} finally {
		signal.removeEventListener("abort", cancel);
		cancel();
		reader.releaseLock();
	}
}

async function getUsage(token: string, id: string, signal: AbortSignal) {
	let response: Response;
	try {
		response = await fetch(`${CODEX_BASE}/wham/usage`, {
			headers: { Accept: "application/json", Authorization: `Bearer ${token}`, "ChatGPT-Account-Id": id },
			credentials: "omit",
			redirect: "error",
			signal,
		});
	} catch {
		checkSignal(signal);
		throw new SourceError("network");
	}
	if (signal.aborted || response.redirected || !response.ok) {
		void response.body?.cancel().catch(() => {});
		checkSignal(signal);
		if (response.redirected) throw new SourceError("invalid");
		const { status } = response;
		const code = status === 401 || status === 403 ? "login" : status === 429 ? "rate" :
			status >= 500 && status < 600 ? "service" : "http";
		const header = response.headers.get("retry-after")?.trim() ?? null;
		const at = retryTime(header);
		throw new SourceError(code, at, status, at > 0 && !!header && !/^\d+$/.test(header));
	}
	return readJson(response, signal);
}

function accountId(token: string): string | undefined {
	if (!/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token)) return;
	try {
		// Consistency check on a credential resolved by Pi, not JWT verification.
		const claims = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8"));
		const id = claims["https://api.openai.com/auth"]?.chatgpt_account_id;
		if (claims.iss === "https://auth.openai.com" && typeof id === "string" && /^[\w.-]{1,256}$/.test(id)) return id;
	} catch { /* Not a Codex access token. */ }
}

type Registry = Pick<ExtensionContext["modelRegistry"], "getProviderAuthStatus" | "getProviderAuth">;

// Pi 1.12 cannot cancel getProviderAuth(). Serialize it on the same registry,
// including across monitor replacement. An aborted waiter leaves no listener.
const resolving = new WeakMap<Registry, EventTarget>();
async function authorization(registry: Registry, signal: AbortSignal, check: () => void) {
	let lock: EventTarget | undefined;
	while ((lock = resolving.get(registry))) {
		check();
		try { await once(lock, "idle", { signal }); }
		catch { checkSignal(signal); throw new SourceError("network"); }
	}
	function validate() {
		check();
		let source;
		try { source = registry.getProviderAuthStatus(CODEX)?.source; }
		catch { throw new SourceError("unsupported"); }
		checkLocal(signal);
		// Status can be unset just after native login; the resolved result must still be OAuth.
		if (source !== undefined && source !== "stored") throw new SourceError("login");
	}
	validate();
	lock = new EventTarget();
	resolving.set(registry, lock);
	let resolved;
	try { resolved = await registry.getProviderAuth(CODEX); }
	catch { /* Report a fixed code below, never the host error. */ }
	finally {
		resolving.delete(registry);
		lock.dispatchEvent(new Event("idle"));
	}
	validate();
	const token = resolved?.auth?.apiKey;
	if (resolved?.source !== "OAuth" || typeof token !== "string" || !token) throw new SourceError("login");
	if (resolved.auth.baseUrl !== undefined && resolved.auth.baseUrl !== CODEX_BASE) throw new SourceError("unsupported");
	const id = accountId(token);
	if (!id) throw new SourceError("login");
	return { token, id };
}

export async function loadQuota(registry: Registry, signal: AbortSignal, supported: QuotaGuard, bind?: (scope: string) => void) {
	function check(tag?: string) {
		checkLocal(signal);
		const allowed = permits(() => supported(tag));
		checkLocal(signal);
		if (!allowed) throw new SourceError(tag && permits(supported) ? "changed" : "unsupported");
	}
	const { token, id } = await authorization(registry, signal, check);
	checkLocal(signal);
	// An in-memory equality key only, never part of a snapshot. Token rotation also invalidates.
	const tag = createHash("sha256").update(token).digest("hex");
	bind?.(tag);
	check(tag); // Re-read the current slot; the file watcher may not have fired yet.
	const payload = await getUsage(token, id, signal);
	checkSignal(signal);
	const windows = parseQuota(payload, Date.now());
	if (!windows.length) throw new SourceError("empty");
	// Native login, refresh and another Pi window need not emit an account event.
	if ((await authorization(registry, signal, check)).token !== token) throw new SourceError("changed");
	check(tag);
	return windows;
}
