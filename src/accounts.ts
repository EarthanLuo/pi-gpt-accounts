import { createHash, randomUUID } from "node:crypto";
import { closeSync, fsyncSync, lstatSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { OAuthAuth, OAuthCredential } from "@earendil-works/pi-ai";
import lockfile from "proper-lockfile";

export const PROVIDER = "openai-codex";
const PARKED = "pi-gpt-accounts:";
const REFRESH_WINDOW = 5 * 60_000;
const RESERVED = ["add", "login", "rename", "remove"];

// Only errors created here are safe to show. Provider and JSON errors can contain secrets.
export class AccountError extends Error {}
export interface Profile { id: string; name: string }
export interface Accounts { active?: Profile; profiles: Profile[] }
type Json = Record<string, unknown>;

function checkName(name: string) {
	if (!/^[\p{L}\p{N}][\p{L}\p{N}_-]{0,23}$/u.test(name) || RESERVED.includes(name.toLowerCase())) {
		throw new AccountError("别名限 1–24 个字母、汉字、数字、- 或 _，不能以符号开头或使用命令名。");
	}
}

function object(value: unknown): value is Json {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

function readObject(path: string, optional = false): Json {
	try {
		const value: unknown = JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));
		if (object(value)) return value;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			if (optional) return {};
			throw new AccountError("请先用 /login openai-codex 登录第一个账号。");
		}
	}
	throw new AccountError("无法读取 Pi 账号配置，请检查 auth.json 和 gpt-accounts.json。");
}

function credential(value: unknown): OAuthCredential {
	if (!object(value) || value.type !== "oauth" || typeof value.refresh !== "string" || !value.refresh ||
		typeof value.access !== "string" || !value.access || !Number.isFinite(value.expires)) {
		throw new AccountError("只支持完整的 Codex OAuth 登录，未替换已有凭据。");
	}
	return value as OAuthCredential;
}

// Match the workspace Pi uses for its request header and WebSocket pool, not a rotating token.
function identity(value: OAuthCredential) {
	try {
		const claims = JSON.parse(Buffer.from(value.access.split(".")[1], "base64url").toString("utf8"));
		const auth = claims["https://api.openai.com/auth"];
		const workspace = auth?.chatgpt_account_id;
		const user = auth?.chatgpt_user_id ?? claims.sub;
		if (claims.iss === "https://auth.openai.com" && typeof workspace === "string" && workspace &&
			typeof user === "string" && user && (value.accountId === undefined || value.accountId === workspace)) {
			return { id: createHash("sha256").update(workspace).digest("hex").slice(0, 24), user };
		}
	} catch { /* Never expose a token parsing error. */ }
	throw new AccountError("无法确认 Codex 用户和工作区，未更改登录。");
}

// A business workspace can be shared by multiple users. Do not rebind a label to another member.
function checkReplacement(current: OAuthCredential, next: OAuthCredential) {
	const original = identity(current);
	const replacement = identity(credential(next));
	if (original.id !== replacement.id || original.user !== replacement.user) {
		throw new AccountError("登录的不是原用户和工作区，原授权已保留。");
	}
}

// Same-directory replacement prevents a partial write from truncating all providers.
function replace(path: string, data: Json) {
	const stat = lstatSync(path, { throwIfNoEntry: false });
	if (stat && (!stat.isFile() || stat.nlink !== 1 || (process.getuid && stat.uid !== process.getuid()))) {
		throw new AccountError("不支持链接或其他用户管理的账号文件。");
	}
	const tmp = `${path}.${randomUUID()}.tmp`;
	const fd = openSync(tmp, "wx", 0o600);
	try {
		try {
			writeFileSync(fd, JSON.stringify(data, null, 2));
			fsyncSync(fd);
		} finally { closeSync(fd); }
		renameSync(tmp, path);
	} catch (error) {
		try { unlinkSync(tmp); } catch { /* Only the uncommitted staging file. */ }
		throw error;
	}
}

export function unique(profiles: Profile[], name: string) {
	checkName(name);
	if (profiles.some(p => p.name.toLowerCase() === name.toLowerCase())) throw new AccountError("别名已存在，请换一个。");
}

function load(authPath: string, labelsPath: string) {
	const auth = readObject(authPath);
	const labels = readObject(labelsPath, true);
	const profiles: Profile[] = [];
	const activeId = Object.hasOwn(auth, PROVIDER) ? identity(credential(auth[PROVIDER])).id : undefined;
	const ids = new Set<string>();
	if (activeId) ids.add(activeId);
	for (const key of Object.keys(auth)) {
		if (!key.startsWith(PARKED)) continue;
		const { id } = identity(credential(auth[key]));
		if (key !== PARKED + id) throw new AccountError("备用账号与存储位置不匹配，已停止操作。");
		ids.add(id);
	}
	for (const id of ids) {
		const fallback = ids.size === 1 && id === activeId ? "main" : `user-${id.slice(0, 6)}`;
		const name = labels[id] ?? fallback;
		if (typeof name !== "string") throw new AccountError("账号别名配置无效。");
		unique(profiles, name);
		profiles.push({ id, name });
	}
	const active = profiles.find(p => p.id === activeId);
	return { auth, active, profiles };
}

type State = ReturnType<typeof load>;
function requireProfile(state: State, target: Profile) {
	if (!state.profiles.some(p => p.id === target.id && p.name === target.name)) {
		throw new AccountError("账号列表已变化，请重新打开 /gpt。");
	}
}

export function accountStore(dir: string) {
	const authPath = join(dir, "auth.json");
	const labelsPath = join(dir, "gpt-accounts.json");

	// Pi 1.12 uses proper-lockfile on auth.json for login, logout and OAuth rotation.
	// Read again inside that lock. Never hold it while waiting for human interaction.
	async function update(change: (state: State) => Promise<void> | void) {
		let compromised = false;
		const release = await lockfile.lock(authPath, {
			// Pi's synchronous reader considers an idle lock stale after 10 seconds.
			stale: 30_000, update: 3000, retries: { retries: 35, minTimeout: 25, maxTimeout: 600 },
			onCompromised: () => { compromised = true; },
		});
		try {
			const state = load(authPath, labelsPath);
			const before = JSON.stringify(state.auth);
			const labels = () => Object.fromEntries(state.profiles.map(p => [p.id, p.name]));
			const old = labels();
			await change(state);
			if (compromised) throw new AccountError("账号文件锁已失效，请重试。");
			// Labels have no credentials. Add them first and remove them last, so an
			// interrupted operation can leave an unused label but never an unlabeled login.
			const next = labels();
			const removing = state.profiles.length < Object.keys(old).length;
			if (!removing && JSON.stringify(old) !== JSON.stringify(next)) replace(labelsPath, next);
			if (JSON.stringify(state.auth) !== before) replace(authPath, state.auth);
			if (removing) replace(labelsPath, next);
		} finally { await release(); }
	}

	return {
		paths: [authPath, labelsPath],
		list(): Accounts {
			const { active, profiles } = load(authPath, labelsPath);
			return { active, profiles };
		},
		add(name: string, login: OAuthCredential) {
			return update(({ auth, profiles, active }) => {
				unique(profiles, name);
				const { id } = identity(credential(login));
				const known = profiles.find(p => p.id === id);
				if (known) throw new AccountError(`已登录过「${known.name}」。请在浏览器中选择另一个账号或工作区。`);
				profiles.push({ id, name });
				auth[active ? PARKED + id : PROVIDER] = login;
			});
		},
		login(target: Profile, login: OAuthCredential) {
			return update(state => {
				requireProfile(state, target);
				const key = state.active?.id === target.id ? PROVIDER : PARKED + target.id;
				checkReplacement(credential(state.auth[key]), login);
				state.auth[key] = login;
			});
		},
		rename(target: Profile, name: string) {
			return update(state => {
				requireProfile(state, target);
				if (state.active?.id !== target.id) throw new AccountError("当前账号已变化，请重试。");
				unique(state.profiles.filter(p => p !== state.active), name);
				state.active.name = name;
			});
		},
		remove(target: Profile) {
			return update(state => {
				requireProfile(state, target);
				if (state.active?.id === target.id) throw new AccountError("不能移除当前账号，请先切换。");
				delete state.auth[PARKED + target.id];
				state.profiles = state.profiles.filter(p => p.id !== target.id);
			});
		},
		use(target: Profile, refresh?: OAuthAuth["refresh"]) {
			return update(async state => {
				requireProfile(state, target);
				const { auth, active } = state;
				if (active?.id === target.id) return;
				let next = credential(auth[PARKED + target.id]);
				if (next.expires <= Date.now() + REFRESH_WINDOW) {
					if (!refresh) throw new AccountError("目标账号需要联网续期，请退出离线模式后重试。");
					try {
						const renewed = await refresh(next, AbortSignal.timeout(15_000));
						checkReplacement(next, renewed);
						if (renewed.expires <= Date.now()) throw new Error();
						next = renewed;
					} catch {
						throw new AccountError(`续期失败，未切换。请检查网络或用 /gpt login ${target.name} 重新授权。`);
					}
				}
				if (active) auth[PARKED + active.id] = auth[PROVIDER];
				auth[PROVIDER] = next;
				delete auth[PARKED + target.id];
			});
		},
	};
}
