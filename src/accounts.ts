import { createHash } from "node:crypto";
import type { OAuthAuth, OAuthCredential } from "@earendil-works/pi-ai";
import { AccountError, type Accounts, type Action, plan, type Profile, sameAccount, unique } from "./domain.ts";
import { accountFiles, type Json, object } from "./files.ts";
import { CODEX as PROVIDER, online } from "./access.ts";

export { AccountError, type Accounts, type Profile, unique } from "./domain.ts";
export { PROVIDER };
const PARKED = "pi-gpt-accounts:";
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const slot = (p: Profile, active?: Profile) => p === active ? PROVIDER : PARKED + p.id;

// Consistency check on Pi's stored/returned OAuth credential, not JWT authentication.
// Use the same workspace claim and decoder as Pi's Codex request and WebSocket pool.
function describe(value: unknown, name: string, now: number): Profile {
	if (!object(value) || value.type !== "oauth" || typeof value.refresh !== "string" || !value.refresh.trim() ||
		typeof value.access !== "string" || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(value.access) ||
		typeof value.expires !== "number" || !Number.isSafeInteger(value.expires)) {
		throw new AccountError("Only a complete Codex OAuth login is supported. Existing credentials were not replaced.");
	}
	try {
		const claims = JSON.parse(atob(value.access.split(".")[1]));
		const auth = claims["https://api.openai.com/auth"];
		const workspace = auth?.chatgpt_account_id;
		const user = auth?.chatgpt_user_id ?? claims.sub;
		if (claims.iss === "https://auth.openai.com" && typeof workspace === "string" && /^[\w.-]{1,256}$/.test(workspace) &&
			typeof user === "string" && user.trim() && (value.accountId === undefined || value.accountId === workspace)) {
			return {
				id: digest(workspace).slice(0, 24), member: digest(JSON.stringify([workspace, user])),
				revision: digest(JSON.stringify(value)), name,
				status: value.expires <= now ? "expired" : value.expires <= now + 300_000 ? "expiring" : "fresh",
			};
		}
	} catch { /* Do not forward JSON errors or token fragments. */ }
	throw new AccountError("Cannot verify the Codex user and workspace. The login was not changed.");
}

function catalog(auth: Json, labels: Json, now: number): Accounts {
	const active = Object.hasOwn(auth, PROVIDER) ? describe(auth[PROVIDER], "", now) : undefined;
	const profiles = active ? [active] : [];
	for (const [key, value] of Object.entries(auth)) {
		if (!key.startsWith(PARKED)) continue;
		const backup = describe(value, "", now);
		if (key !== PARKED + backup.id || backup.id === active?.id) {
			throw new AccountError("A backup authorization is duplicated or in the wrong slot. Stopped. Check the Pi login first; do not overwrite or sign out.");
		}
		profiles.push(backup);
	}
	// Allocate fallback names after explicit aliases, independent of which slot is active.
	const names = new Map<string, string>();
	const used = new Set<string>();
	for (const [id, name] of Object.entries(labels)) {
		if (!/^[a-f0-9]{24}$/.test(id)) continue;
		if (typeof name !== "string") throw new AccountError("Invalid account alias configuration. Check gpt-accounts.json.");
		unique([], name);
		names.set(id, name);
	}
	for (const p of profiles) {
		const name = names.get(p.id)?.toLowerCase();
		if (name && used.has(name)) throw new AccountError("Duplicate account alias. Check gpt-accounts.json.");
		if (name) used.add(name);
	}
	let index = 1;
	for (const id of profiles.map(p => p.id).sort()) {
		if (names.has(id)) continue;
		while (used.has(`account-${index}`)) index++;
		names.set(id, profiles.length === 1 && active ? "main" : `account-${index++}`);
	}
	const named = profiles.map(p => ({ ...p, name: names.get(p.id)! }));
	return { active: active && named[0], profiles: named };
}

function incoming(login: OAuthCredential, name: string) {
	const profile = describe(login, name, Date.now());
	if (profile.status === "expired") throw new AccountError("The new authorization is expired. The original was not replaced. Sign in again.");
	return profile;
}

export function accountStore(dir: string, signal?: AbortSignal, authorize: () => void = () => {}) {
	const files = accountFiles(dir);
	function apply(action: Action, menu?: Accounts, login?: OAuthCredential, refresh?: OAuthAuth["refresh"]) {
		return files.update(action.kind, async (auth, labels, labelsCurrent) => {
			authorize();
			if (action.kind === "add" || action.kind === "login") {
				if (!login || incoming(login, action.profile.name).revision !== action.profile.revision) throw new AccountError("The new authorization changed. Sign in again.");
			}
			const state = catalog(auth, labels, Date.now());
			const next = plan(state, action, menu);
			const result = { kind: action.kind, changed: true, activated: !sameAccount(state.active, next.active) };
			if (action.kind === "rename") {
				if (action.name === action.target.name) return { result: { ...result, changed: false } };
				return { labels: { ...labels, [action.target.id]: action.name }, result };
			}
			if (action.kind === "add") {
				const names = { ...labels };
				for (const p of next.profiles) names[p.id] = p.name;
				return { auth: { ...auth, [slot(action.profile, next.active)]: login }, labels: names, result };
			}
			const target = state.profiles.find(p => p.id === action.target.id)!;
			const key = slot(target, state.active);
			if (action.kind === "login") return { auth: { ...auth, [key]: login }, result };
			const updated = { ...auth };
			delete updated[key];
			if (action.kind === "remove") {
				const names = { ...labels };
				delete names[target.id];
				return { auth: updated, labels: names, result };
			}
			if (!result.activated) return { result: { ...result, changed: false } };
			let selected = auth[key] as OAuthCredential;
			if (next.refresh) {
				if (!refresh || !online()) throw new AccountError("The target account needs an online renewal. Exit offline mode and try again.");
				try {
					// Like Pi, finish an in-flight rotation even on shutdown. The old token may be spent.
					selected = await refresh(selected, AbortSignal.timeout(15_000));
					if (!sameAccount(target, incoming(selected, target.name))) throw new Error();
				} catch {
					throw new AccountError("Renewal failed; not switched. The remote state cannot be confirmed. Select this account in /gpt to reauthorize.");
				}
				try {
					signal?.throwIfAborted();
					authorize();
					if (!labelsCurrent()) throw new Error();
				} catch {
					return { auth: { ...auth, [key]: selected }, rotated: true, preserveRotation: true, result: { ...result, activated: false } };
				}
			}
			if (state.active) updated[PARKED + state.active.id] = auth[PROVIDER];
			updated[PROVIDER] = selected;
			return { auth: updated, rotated: next.refresh, result };
		}, signal);
	}
	// Only the live observer compares the active token with a registry result.
	// Neither parked tokens nor the menu/planner profiles need equality tags.
	function inspect() {
		const { auth, labels } = files.read();
		const state = catalog(auth.data, labels.data, Date.now());
		const active = auth.data[PROVIDER] as OAuthCredential | undefined;
		return { state, accessTag: active && digest(active.access) };
	}
	return {
		paths: files.paths,
		inspect,
		list: () => inspect().state,
		async add(name: string, login: OAuthCredential, menu?: Accounts) {
			return apply({ kind: "add", profile: incoming(login, name) }, menu, login);
		},
		async login(target: Profile, login: OAuthCredential, menu?: Accounts) {
			return apply({ kind: "login", target, profile: incoming(login, target.name) }, menu, login);
		},
		rename(target: Profile, name: string, menu?: Accounts) {
			return apply({ kind: "rename", target, name }, menu);
		},
		remove(target: Profile, menu?: Accounts) {
			return apply({ kind: "remove", target }, menu);
		},
		use(target: Profile, refresh?: OAuthAuth["refresh"], menu?: Accounts) {
			return apply({ kind: "switch", target }, menu, undefined, refresh);
		},
	};
}
export type Store = ReturnType<typeof accountStore>;
