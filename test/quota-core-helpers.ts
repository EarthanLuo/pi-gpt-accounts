import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { CODEX } from "../src/access.ts";

export const now = Date.UTC(2032, 1, 28, 12);
export const issuer = "https://auth.openai.com";
export const baseUrl = "https://chatgpt.com/backend-api";
export const usage = `${baseUrl}/wham/usage`;
export const flush = () => setImmediate();
export const ok = () => true;

export function token(id = "fixture-workspace", revision = "fixture", iss = issuer) {
	const claims = { iss, "https://api.openai.com/auth": { chatgpt_account_id: id } };
	return `fixture.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.${revision}`;
}

export function sample(used = 32, reset_at = now / 1000 + 3600) {
	return Response.json({ rate_limit: { primary_window: { limit_window_seconds: 18000, used_percent: used, reset_at } } });
}

export function fakeRegistry() {
	const settings = {
		key: token(),
		status: { configured: true, source: "stored" } as { configured: boolean; source?: string },
	};
	function auth(key = settings.key) {
		return { source: "OAuth", auth: { apiKey: key } };
	}
	const resolutions: string[] = [];
	const r = {
		getProviderAuthStatus(provider: string) { assert.equal(provider, CODEX); return settings.status; },
		getProviderAuth(provider: string): Promise<unknown> {
			resolutions.push(provider);
			return Promise.resolve(auth());
		},
	};
	return { r, settings, auth, resolutions, registry: r as unknown as ExtensionContext["modelRegistry"] };
}

type FakeFetch = (url: string, init: RequestInit) => Response | Promise<Response>;
interface Timer { at: number; run(): void; unref(): Timer }

export function host(t: TestContext, respond: FakeFetch = () => sample()) {
	for (const key of ["PI_OFFLINE", "PI_SUBAGENT_CHILD"]) {
		const previous = process.env[key];
		delete process.env[key];
		t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
	}
	const calls: { url: string; init: RequestInit }[] = [];
	let monotonic = 0;
	let wallOffset = now;
	let wakes = 0;
	const timers = new Set<Timer>();
	t.mock.method(Date, "now", () => wallOffset + monotonic);
	t.mock.method(performance, "now", () => monotonic);
	t.mock.method(globalThis, "setTimeout", (run: () => void, delay: number) => {
		assert.ok(delay >= 1 && delay <= 2_147_483_647);
		const timer: Timer = { at: monotonic + delay, run, unref: () => timer };
		timers.add(timer);
		return timer;
	});
	t.mock.method(globalThis, "clearTimeout", (id?: Timer) => { if (id) timers.delete(id); });
	t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
		calls.push({ url, init });
		assert.equal(url, usage);
		return respond(url, init);
	});
	const fake = fakeRegistry();
	const context = { mode: "tui", hasUI: true, modelRegistry: fake.registry };
	return {
		...fake, calls, timers, context, ctx: context as unknown as ExtensionContext,
		jump(ms: number) { wallOffset += ms; },
		async advance(ms: number) {
			const end = monotonic + ms;
			await flush();
			for (;;) {
				const timer = [...timers].sort((a, b) => a.at - b.at)[0];
				if (!timer || timer.at > end) break;
				assert.ok(++wakes < 5000, "timer storm");
				monotonic = timer.at;
				timers.delete(timer);
				timer.run();
				await flush();
			}
			monotonic = end;
		},
	};
}
