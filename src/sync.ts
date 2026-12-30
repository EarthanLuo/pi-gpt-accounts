import { unwatchFile, watchFile } from "node:fs";
import type { Store } from "./accounts.ts";
import type { Accounts } from "./domain.ts";

// Publish the same observation to the footer and quota. An unreadable store is
// unknown (undefined), not a successful read with no active login.
export function observe(store: Store, supported: () => void, publish: (state?: Accounts) => void) {
	let stopped = false;
	let retry: NodeJS.Timeout | undefined;
	function sync(recheck = false) {
		if (stopped) return;
		clearTimeout(retry);
		let observation: ReturnType<Store["inspect"]>;
		try {
			supported();
			observation = store.inspect();
		} catch {
			publish(undefined);
			// A native in-place write can be visible between truncate and close.
			if (!recheck) retry = setTimeout(() => sync(true), 500).unref();
			return;
		}
		publish(observation.state);
		return observation;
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
		},
	};
}
