import type { OAuthAuth } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { AccountError, accountStore, type Profile, unique } from "./accounts.ts";
import { sameAccount, stale } from "./domain.ts";
import { signIn } from "./login.ts";
import { online } from "./access.ts";

const ADD = "+ Add account";
const QUOTA = "Personal quota";
const SWITCH = "Switch to this account";
const RENAME = "Rename";
const LOGIN = "Reauthorize";
const REMOVE = "Remove backup account";
const PREVIOUS = "Previous page";
const NEXT = "Next page";
const status = { fresh: "Valid", expiring: "Expiring soon", expired: "Expired" };
const row = (p: Profile, current: boolean) => `${current ? "Current" : "Backup"} · ${p.name} · ${status[p.status]}`;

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
				render: width => new Text(cancel.signal.aborted ? "Finishing operation…" :
					`Verifying and saving account · ${hint} cancel wait\nA renewal already sent will finish and be saved; cancelling will not switch.`, 1, 0).render(width),
				invalidate() {},
				handleInput(data) {
					if (keys.matches(data, "tui.select.cancel")) { cancel.abort(); tui.requestRender(); }
				},
			};
		});
		if (!work) throw new AccountError("Account operation did not start.");
		try { return await work; }
		catch (error) {
			if (cancel.signal.aborted && !(error instanceof AccountError)) throw new AccountError("Stopped waiting; no changes were committed.");
			throw error;
		}
	}
	async function askName(title: string, others: readonly Profile[]) {
		let hint = "Use a non-sensitive alias only; do not enter an email or key";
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
	let notice = args.trim() ? "\nArguments ignored. Choose from the menu." : "";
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
		const title = `GPT accounts · all windows in the same Pi directory${active ? "" : "\nNot signed in. The first account added becomes current."}${notice}`;
		const navigation = [...(page ? [PREVIOUS] : []), ...(page + 1 < pages ? [NEXT] : [])];
		const choice = await ui.select(title + (pages > 1 ? `\n${page + 1}/${pages} · ${profiles.length} accounts` : ""), [...rows, ADD, ...navigation, QUOTA], { signal });
		notice = "";
		if (!choice || signal.aborted) return;
		if (choice === NEXT || choice === PREVIOUS) { page += choice === NEXT ? 1 : -1; continue; }
		if (choice === QUOTA) { await openQuota(); continue; }
		if (choice === ADD) {
			while (!signal.aborted) {
				const name = await askName(active ? "Add backup account" : "Add current account", profiles);
				if (!name || signal.aborted) break;
				const login = await signIn(ctx, getAuth(), name, signal);
				if (!login) continue;
				const result = await save(() => store.add(name, login, state));
				return result.activated ? `Added "${name}" and made it current.` : `Added backup account "${name}". The current account did not change.`;
			}
			continue;
		}
		const target = visible[rows.indexOf(choice)];
		if (!target) return;
		const current = target === active;
		const actions = current ? [RENAME, LOGIN] : [SWITCH, RENAME, LOGIN, REMOVE];
		while (!signal.aborted) {
			const action = await ui.select(`GPT accounts\n${row(target, current)}`, actions, { signal });
			if (!action || signal.aborted) break;
			if (action === RENAME) {
				const name = await askName(`Rename "${target.name}"`, profiles.filter(p => p !== target));
				if (!name || signal.aborted) continue;
				const result = await save(() => store.rename(target, name, state));
				return result.changed ? `Renamed to "${name}".` : "Alias unchanged.";
			}
			if (action === LOGIN) {
				const login = await signIn(ctx, getAuth(), target.name, signal);
				if (!login) continue;
				await save(() => store.login(target, login, state));
				return `Updated authorization for "${target.name}" without switching accounts.`;
			}
			if (action === REMOVE) {
				if (!await confirm(`Remove "${target.name}"?\nThis deletes the backup authorization for the same Pi directory; you must sign in again. It does not revoke the remote authorization.`, "Confirm removal")) continue;
				await save(() => store.remove(target, state));
				return `Removed backup account "${target.name}".`;
			}
			if (action === SWITCH) {
				const renewal = target.status === "fresh" ? "" : "\nWill renew online first.";
				if (!await confirm(`Switch account · ${active?.name ?? "signed out"} → ${target.name}\nAll windows in the same Pi directory: later Codex requests may carry existing conversation. Sent requests are not replayed.${renewal}`, "Confirm switch")) continue;
				const oauth = getAuth();
				const result = await save(() => store.use(target, online() ? oauth.refresh : undefined, state));
				if (result.changed && !result.activated) throw new AccountError("Renewal result was saved, but the account was not switched. Check the current window state.");
				if (!sameAccount(store.list().active, target)) stale();
				return result.changed ? `Switched to "${target.name}".` : `"${target.name}" is already the current account.`;
			}
		}
	}
}
