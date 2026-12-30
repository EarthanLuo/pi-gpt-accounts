import { unwatchFile, watchFile } from "node:fs";
import type { Store } from "./accounts.ts";
import { sameAccount, type Accounts } from "./domain.ts";

// Notifications are invalidations, not a stream of operations. Only observed changes
// of user/workspace (including sign-in/out) invalidate quota, not token rotation.
export function observe(store: Store, supported: () => void, status: (value?: string) => void, changed: (signedIn: boolean) => void) {
	let previous: Accounts | undefined;
	let stopped = false;
	let retry: NodeJS.Timeout | undefined;
	function sync(recheck = false) {
		if (stopped) return;
		clearTimeout(retry);
		let state: Accounts;
		try {
			supported();
			state = store.list();
		} catch {
			status("GPT: 状态未知");
			// A native in-place write can be visible between truncate and close.
			if (!recheck) retry = setTimeout(() => sync(true), 500).unref();
			return;
		}
		const invalidate = previous && !sameAccount(previous.active, state.active);
		previous = state;
		status(state.active ? `GPT: ${state.active.name}` : "GPT: 未登录");
		if (invalidate) changed(!!state.active);
		return state;
	}
	const onFileChange = () => sync();
	for (const path of store.paths) watchFile(path, { interval: 1000, persistent: false }, onFileChange);
	sync();
	return {
		sync,
		stop() {
			if (stopped) return;
			stopped = true;
			clearTimeout(retry);
			for (const path of store.paths) unwatchFile(path, onFileChange);
			status(undefined);
		},
	};
}
