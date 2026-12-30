import { resolve } from "node:path";
import { type ExtensionAPI, type ExtensionContext, getAgentDir, VERSION } from "@earendil-works/pi-coding-agent";
import { CODEX_BASE as OFFICIAL, interactive as main } from "./src/access.ts";
import { AccountError, accountStore, PROVIDER } from "./src/accounts.ts";
import { type Accounts, sameAccount } from "./src/domain.ts";
import { menu } from "./src/menu.ts";
import { personalQuota } from "./src/quota/ui.ts";
import { observe } from "./src/sync.ts";

const KEY = "pi-gpt-accounts";

function codex(ctx: ExtensionContext, dir: string) {
	if (!main(ctx)) throw new AccountError("请在 Pi 主交互终端使用 /gpt。");
	const registry = ctx.modelRegistry;
	// Pi 1.12 has no public binding check. Read only the backend path metadata;
	// never call private methods or assume an SDK host uses the default store.
	type Binding = { authPath?: unknown; storage?: { authPath?: unknown; withLockAsync?: unknown } };
	const binding = registry as unknown as { runtime?: { credentials?: { store?: Binding } } };
	const store = binding.runtime?.credentials?.store;
	const path = store?.authPath;
	if (VERSION !== "1.12.0" || typeof path !== "string" || store?.storage?.authPath !== path ||
		typeof store.storage.withLockAsync !== "function" || resolve(path) !== resolve(dir, "auth.json") || getAgentDir() !== dir) {
		throw new AccountError("无法确认授权存储。仅支持 Pi 1.12.0 标准文件存储。");
	}
	const provider = registry.getProvider(PROVIDER);
	const source = registry.getProviderAuthStatus(PROVIDER).source;
	if (!provider?.auth.oauth || provider.baseUrl !== OFFICIAL || (source && source !== "stored") ||
		registry.getRegisteredProviderIds().includes(PROVIDER) || registry.getAll().some(m => m.provider === PROVIDER &&
			(m.baseUrl !== OFFICIAL || m.api !== "openai-codex-responses"))) {
		throw new AccountError("仅支持 Pi 内置的官方 openai-codex，不能切换自定义接口或临时密钥。");
	}
	return provider.auth.oauth;
}

function start(pi: ExtensionAPI, ctx: ExtensionContext) {
	const dir = getAgentDir();
	const controller = new AbortController();
	const { signal } = controller;
	let running: Promise<void> | undefined;
	function check(context: ExtensionContext) {
		signal.throwIfAborted();
		if (!context.isIdle()) throw new AccountError("请等当前操作结束，或先按 Esc 停止重试。");
		return codex(context, dir);
	}
	let availability: AbortController | undefined;
	function invalidate(signedIn: boolean) {
		pi.events.emit(`${KEY}:changed`, undefined);
		availability?.abort();
		if (ctx.modelRegistry.getProviderAuthStatus(PROVIDER).configured === signedIn && !availability) return;
		// Request auth is resolved from the file, but Pi also caches model availability.
		const job = new AbortController();
		availability = job;
		void ctx.modelRegistry.refresh({
			allowNetwork: false, providers: [PROVIDER], signal: AbortSignal.any([signal, job.signal, AbortSignal.timeout(5000)]),
		}).catch(() => undefined).then(result => {
			if (signal.aborted || job.signal.aborted) return;
			availability = undefined;
			if (!result || result.aborted || result.errors.size) ctx.ui.notify("模型列表未同步。请用 /reload 核对。", "warning");
		});
	}
	// Keep the last valid observation across transient read failures for the public
	// event. The private balance must disappear even when identity is just unknown.
	let previous: Accounts | undefined;
	let known = false;
	const quota = personalQuota(ctx, (tag): boolean => {
		if (signal.aborted) return false;
		if (tag !== undefined) return watcher.sync()?.accessTag === tag;
		codex(ctx, dir);
		return known;
	});
	const watcher = observe(accountStore(dir), () => codex(ctx, dir), state => {
		const changed = state && previous && !sameAccount(previous.active, state.active);
		const reset = changed || known !== !!state;
		const renamed = previous?.active?.name !== state?.active?.name;
		const renewed = previous?.active?.revision !== state?.active?.revision;
		const initial = !previous;
		known = !!state;
		if (state) previous = state;
		if (reset) quota.accountChanged();
		else if (renewed && known) quota.credentialsChanged();
		if (initial || reset || renamed) {
			ctx.ui.setStatus(KEY, !state ? "GPT: 状态未知" : state.active ? `GPT: ${state.active.name}` : "GPT: 未登录");
		}
		if (changed) invalidate(!!state.active);
	});
	quota.start();

	async function run(args: string, command: ExtensionContext) {
		try {
			const message = await menu(command, dir, () => check(command), signal, args, async () => {
				watcher.sync(); // Do not open a cached balance for a just-replaced login.
				await quota.open();
			});
			if (!message || signal.aborted) return;
			const state = watcher.sync();
			if (!state) throw new AccountError("操作已提交，但无法核对最新状态。请用 /gpt 检查。");
			if (!signal.aborted) command.ui.notify(message, "info");
		} catch (error) {
			if (!signal.aborted) command.ui.notify(error instanceof AccountError ? error.message : "结果未确认，请先用 /gpt 核对，勿重复操作。", "error");
		}
	}
	return {
		async open(args: string, command: ExtensionContext) {
			if (running) return command.ui.notify("已有账号操作进行中。", "warning");
			running = run(args, command);
			try { await running; } finally { running = undefined; }
		},
		settled: quota.settled,
		async stop() {
			controller.abort();
			watcher.stop();
			quota.stop();
			ctx.ui.setStatus(KEY, undefined);
			await running; // Let an already-issued OAuth rotation persist to its original slot.
		},
	};
}

export default function gptAccounts(pi: ExtensionAPI) {
	if (process.env.PI_SUBAGENT_CHILD === "1") return;
	let session: ReturnType<typeof start> | undefined;
	async function stop() {
		const prior = session;
		session = undefined;
		await prior?.stop();
	}
	pi.on("session_start", async (_event, ctx) => {
		await stop();
		if (main(ctx)) session = start(pi, ctx);
	});
	pi.on("agent_settled", (_, ctx) => {
		if (main(ctx) && ctx.model?.provider === PROVIDER) session?.settled();
	});
	pi.on("session_shutdown", stop);
	pi.registerCommand("gpt", {
		description: "管理同一 Pi 目录的 ChatGPT 账号，查看或刷新当前账号额度",
		async handler(args, ctx) {
			if (session && main(ctx)) await session.open(args, ctx);
		},
	});
}
