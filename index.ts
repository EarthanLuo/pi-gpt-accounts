import { unwatchFile, watchFile } from "node:fs";
import type { OAuthAuth, OAuthCredential } from "@earendil-works/pi-ai";
import { type ExtensionAPI, type ExtensionContext, getAgentDir, LoginDialogComponent } from "@earendil-works/pi-coding-agent";
import { AccountError, accountStore, type Accounts, PROVIDER, unique } from "./src/accounts.ts";

const KEY = "pi-gpt-accounts";
const OFFICIAL = "https://chatgpt.com/backend-api";
const ADD = "＋ 添加账号";
const RENAME = "· 重命名当前账号";
const LOGIN = "· 重新授权";
const REMOVE = "· 移除备用账号";
const offline = () => /^(1|true|on|yes)$/i.test(process.env.PI_OFFLINE ?? "");

// Use Pi's own browser flow and login UI, but do not let /login overwrite the active slot.
async function signIn(ctx: ExtensionContext, oauth: OAuthAuth, name: string) {
	if (offline()) throw new AccountError("离线模式下无法登录。");
	const result = await ctx.ui.custom<OAuthCredential | "failed" | undefined>((tui, _theme, _kb, done) => {
		const dialog = new LoginDialogComponent(tui, PROVIDER, () => {}, undefined, `登录 ChatGPT · ${name}`);
		void oauth.login({
			signal: dialog.signal,
			async prompt(prompt) {
				if (prompt.type === "select" && prompt.options.some(option => option.id === "browser")) return "browser";
				if (prompt.type === "manual_code") return dialog.showManualInput("在浏览器完成登录，或在此粘贴回调网址。Esc 取消。");
				throw new Error("Unsupported login method");
			},
			notify(event) {
				if (event.type === "auth_url") dialog.showAuth(event.url, "请确认登录的是目标账号和工作区。也可以在无痕窗口打开上方链接。");
			},
		}).then(value => done(dialog.signal.aborted ? undefined : value), () => done(dialog.signal.aborted ? undefined : "failed"));
		return dialog;
	}, { blocked: { kind: "auth", message: "登录 ChatGPT" } });
	if (result === "failed") throw new AccountError("ChatGPT 登录失败，未更改原授权。请检查网络后重试。");
	return result;
}

async function choose(ctx: ExtensionContext, state: Accounts) {
	const others = state.profiles.filter(p => p !== state.active).map(p => p.name);
	const choice = await ctx.ui.select(`切换 GPT · 当前：${state.active?.name ?? "未登录"} · 所有 Pi 窗口`, [
		...others, ADD, ...(state.active ? [RENAME] : []), ...(state.profiles.length ? [LOGIN] : []), ...(others.length ? [REMOVE] : []),
	]);
	if (choice === ADD) return "add";
	if (choice === RENAME) return "rename";
	if (choice === REMOVE || choice === LOGIN) {
		const name = await ctx.ui.select(choice, choice === REMOVE ? others : state.profiles.map(p => p.name));
		return name ? `${choice === REMOVE ? "remove" : "login"} ${name}` : undefined;
	}
	return choice;
}

function codexAuth(registry: ExtensionContext["modelRegistry"]) {
	const provider = registry.getProvider(PROVIDER);
	if (!provider?.auth.oauth || provider.baseUrl !== OFFICIAL || registry.getProviderAuthStatus(PROVIDER).source === "runtime" ||
		registry.getRegisteredProviderIds().includes(PROVIDER) || registry.getAll().some(m => m.provider === PROVIDER && m.baseUrl !== OFFICIAL)) {
		throw new AccountError("仅支持 Pi 内置的官方 openai-codex，不能切换自定义接口或临时密钥。");
	}
	return provider.auth.oauth;
}

async function run(args: string, ctx: ExtensionContext, store: ReturnType<typeof accountStore>) {
	const oauth = codexAuth(ctx.modelRegistry);
	const state = store.list();
	const input = args.trim() || await choose(ctx, state);
	if (!input) return;
	const [op, arg, extra] = input.split(/\s+/);
	if (extra) throw new AccountError("用法：/gpt [add|rename|login|remove] 别名，或 /gpt 打开菜单。");

	if (op === "add" || op === "rename") {
		const name = arg ?? (await ctx.ui.input("账号别名（请勿使用邮箱或密码）", "备用"))?.trim();
		if (!name) return;
		if (op === "rename") {
			if (!state.active) throw new AccountError("还没有当前账号。");
			await store.rename(state.active, name);
			return `当前账号已命名为「${name}」。`;
		}
		unique(state.profiles, name);
		const login = await signIn(ctx, oauth, name);
		if (!login) return;
		await store.add(name, login);
		return `已添加「${name}」。${store.list().active?.name === name ? "已作为当前账号。" : `输入 /gpt ${name} 切换。`}`;
	}

	const manage = op === "login" || op === "remove";
	const target = state.profiles.find(p => p.name === (manage ? arg : op));
	if (!target || (!manage && arg)) throw new AccountError("请用 /gpt 选择已有账号，或用 /gpt add 添加。");
	if (op === "remove") {
		if (target === state.active) throw new AccountError("不能移除当前账号，请先切换。");
		if (!await ctx.ui.confirm(`移除「${target.name}」？`, "此操作会移除本机 Pi 保存的授权。下次需重新登录。")) return;
		await store.remove(target);
		return `已移除「${target.name}」。`;
	}
	if (op === "login") {
		const login = await signIn(ctx, oauth, target.name);
		if (!login) return;
		await store.login(target, login);
		return `已更新「${target.name}」的授权。`;
	}
	await store.use(target, offline() ? undefined : oauth.refresh);
	if (store.list().active?.id !== target.id) throw new AccountError("其他窗口已更改账号，请用 /gpt 核对。");
	return `所有 Pi 窗口的新 Codex 请求将使用「${target.name}」。`;
}

export default function gptAccounts(pi: ExtensionAPI) {
	const store = accountStore(getAgentDir());
	let sync: (() => void) | undefined;
	let busy = false;

	pi.on("session_start", (_event, ctx) => {
		if (ctx.mode !== "tui") return;
		let previous: Accounts | undefined;
		sync = () => {
			let state: Accounts;
			try { state = store.list(); } catch { ctx.ui.setStatus(KEY, undefined); return; }
			const changed = previous && previous.active?.id !== state.active?.id;
			previous = state;
			ctx.ui.setStatus(KEY, state.active ? `GPT: ${state.active.name}` : undefined);
			if (changed) pi.events.emit(`${KEY}:changed`, undefined);
		};
		for (const path of store.paths) watchFile(path, { interval: 1000, persistent: false }, sync);
		sync();
	});
	pi.on("session_shutdown", (_event, ctx) => {
		if (!sync) return;
		for (const path of store.paths) unwatchFile(path, sync);
		sync = undefined;
		ctx.ui.setStatus(KEY, undefined);
	});

	pi.registerCommand("gpt", {
		description: "切换所有 Pi 窗口的 Codex 账号：/gpt [别名]，/gpt add [别名] 添加",
		getArgumentCompletions(prefix) {
			try {
				const { profiles, active } = store.list();
				const names = profiles.filter(p => p !== active).map(p => p.name);
				const values = [...names, "add", "rename", "login", "remove"].filter(x => x.startsWith(prefix));
				return values.length ? values.map(value => ({ value, label: value })) : null;
			} catch { return null; }
		},
		async handler(args, ctx) {
			if (ctx.mode !== "tui") return ctx.ui.notify("请在 Pi 交互终端使用 /gpt。", "warning");
			if (busy || !ctx.isIdle()) return ctx.ui.notify("请等当前操作结束，或先按 Esc 停止重试。", "warning");
			busy = true;
			try {
				const message = await run(args, ctx, store);
				if (!message) return;
				sync?.();
				if (!ctx.modelRegistry.getProviderAuthStatus(PROVIDER).configured && store.list().active) {
					await ctx.modelRegistry.refresh({ allowNetwork: false });
				}
				ctx.ui.notify(message, "info");
			} catch (error) {
				ctx.ui.notify(error instanceof AccountError ? error.message : "账号操作未能确认，请检查文件权限或稍后用 /gpt 核对。", "error");
			} finally { busy = false; }
		},
	});
}
