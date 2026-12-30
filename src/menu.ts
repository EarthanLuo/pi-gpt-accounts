import type { OAuthAuth } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { AccountError, accountStore, type Profile, unique } from "./accounts.ts";
import { sameAccount, stale } from "./domain.ts";
import { signIn } from "./login.ts";
import { online } from "./access.ts";

const ADD = "＋ Add account";
const QUOTA = "Personal quota";
const SWITCH = "Switch to this account";
const RENAME = "Rename";
const LOGIN = "Reauthorize";
const REMOVE = "Remove backup account";
const PREVIOUS = "Previous page";
const NEXT = "Next page";
const status = { fresh: "未过期", expiring: "即将到期", expired: "已过期" };
const row = (p: Profile, current: boolean) => `${current ? "当前" : "备用"} · ${p.name} · ${status[p.status]}`;

export async function menu(ctx: ExtensionContext, dir: string, getAuth: () => OAuthAuth, lifetime: AbortSignal,
	args: string, openQuota: () => Promise<void>) {
	const { ui } = ctx;
	const cancel = new AbortController();
	const signal = AbortSignal.any([lifetime, cancel.signal]);
	const store = accountStore(dir, signal, getAuth);
	async function save<T>(commit: () => Promise<T>): Promise<T> {
		let work: Promise<T> | undefined;
		await ui.custom<void>((tui, _theme, keys, done) => {
			const hint = keys.getKeys("tui.select.cancel").join(" / ");
			work = Promise.resolve().then(commit);
			void work.then(() => done(), () => done());
			return {
				render: width => new Text(cancel.signal.aborted ? "正在结束操作…" :
					`正在核对并保存账号 · ${hint} 取消等待\n已发出的续期会完成并保存，取消后不切换。`, 1, 0).render(width),
				invalidate() {},
				handleInput(data) {
					if (keys.matches(data, "tui.select.cancel")) { cancel.abort(); tui.requestRender(); }
				},
			};
		});
		if (!work) throw new AccountError("未启动账号操作。");
		try { return await work; }
		catch (error) {
			if (cancel.signal.aborted && !(error instanceof AccountError)) throw new AccountError("已取消等待，未提交更改。");
			throw error;
		}
	}
	async function askName(title: string, others: readonly Profile[]) {
		let hint = "仅用非敏感别名，勿填邮箱或密钥";
		while (!signal.aborted) {
			const name = (await ui.input(`${title}\n${hint}`, "work", { signal }))?.trim();
			if (!name) return;
			try { unique(others, name); return name; }
			catch (error) { if (!(error instanceof AccountError)) throw error; hint = error.message; }
		}
	}
	async function confirm(title: string, action: string) {
		return await ui.select(title, ["Back", action], { signal, blockedKind: "permission" }) === action;
	}
	let notice = args.trim() ? "\n已忽略参数，请从菜单选择。" : "";
	let page = 0;
	while (!signal.aborted) {
		getAuth();
		const state = store.list();
		const { active, profiles } = state;
		// Pi's selector scrolls by item count, not by rendered height. Keep rows single-line.
		const width = Math.max(12, (process.stdout.columns || 80) - 5);
		const size = Math.min(7, Math.max(1, (process.stdout.rows || 24) - 17));
		const pages = Math.max(1, Math.ceil(profiles.length / size));
		page = Math.min(page, pages - 1);
		const visible = profiles.slice(page * size, (page + 1) * size);
		const rows = visible.map((p, i) => {
			const label = row(p, p === active);
			return visibleWidth(label) <= width ? label : truncateToWidth(`${i + 1}. ${label}`, width);
		});
		const title = `GPT 账号 · 同一 Pi 目录的所有窗口${active ? "" : "\n当前未登录，首次添加将设为当前账号。"}${notice}`;
		const navigation = [...(page ? [PREVIOUS] : []), ...(page + 1 < pages ? [NEXT] : [])];
		const choice = await ui.select(title + (pages > 1 ? `\n${page + 1}/${pages} · 共 ${profiles.length} 个账号` : ""), [...rows, ADD, ...navigation, QUOTA], { signal });
		notice = "";
		if (!choice || signal.aborted) return;
		if (choice === NEXT || choice === PREVIOUS) { page += choice === NEXT ? 1 : -1; continue; }
		if (choice === QUOTA) { await openQuota(); continue; }
		if (choice === ADD) {
			while (!signal.aborted) {
				const name = await askName(active ? "添加备用账号" : "添加当前账号", profiles);
				if (!name || signal.aborted) break;
				const login = await signIn(ctx, getAuth(), name, signal);
				if (!login) continue;
				const result = await save(() => store.add(name, login, state));
				return result.activated ? `已添加并设为当前账号「${name}」。` : `已添加备用账号「${name}」，当前账号不变。`;
			}
			continue;
		}
		const target = visible[rows.indexOf(choice)];
		if (!target) return;
		const current = target === active;
		const actions = current ? [RENAME, LOGIN] : [SWITCH, RENAME, LOGIN, REMOVE];
		while (!signal.aborted) {
			const action = await ui.select(`GPT 账号\n${row(target, current)}`, actions, { signal });
			if (!action || signal.aborted) break;
			if (action === RENAME) {
				const name = await askName(`重命名「${target.name}」`, profiles.filter(p => p !== target));
				if (!name || signal.aborted) continue;
				const result = await save(() => store.rename(target, name, state));
				return result.changed ? `已重命名为「${name}」。` : "别名未变。";
			}
			if (action === LOGIN) {
				const login = await signIn(ctx, getAuth(), target.name, signal);
				if (!login) continue;
				await save(() => store.login(target, login, state));
				return `已更新「${target.name}」的授权，未切换账号。`;
			}
			if (action === REMOVE) {
				if (!await confirm(`移除「${target.name}」？\n同一 Pi 目录将删除此备用授权，需重新登录。不撤销远端授权。`, "Confirm removal")) continue;
				await save(() => store.remove(target, state));
				return `已移除备用账号「${target.name}」。`;
			}
			if (action === SWITCH) {
				const renewal = target.status === "fresh" ? "" : "\n将先联网续期。";
				if (!await confirm(`切换账号 · ${active?.name ?? "未登录"} → ${target.name}\n同一 Pi 目录的所有窗口：后续 Codex 请求可能携带已有对话。已发请求不重放。${renewal}`, "Confirm switch")) continue;
				const oauth = getAuth();
				const result = await save(() => store.use(target, online() ? oauth.refresh : undefined, state));
				if (result.changed && !result.activated) throw new AccountError("已保存续期结果，但未切换。请核对当前窗口状态。");
				if (!sameAccount(store.list().active, target)) stale();
				return result.changed ? `已切换到「${target.name}」。` : `「${target.name}」已是当前账号。`;
			}
		}
	}
}
