import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { CODEX, interactive, online, permits, type QuotaGuard } from "../access.ts";
import type { QuotaWindow } from "./data.ts";
import { nextAt, type Snapshot } from "./policy.ts";
import { poll } from "./poll.ts";
import { loadQuota } from "./sources.ts";

export interface State {
	quota: Snapshot<QuotaWindow[]>;
	offline?: boolean;
}

// Calendar and freshness transitions can redraw without a network request.
function deadline({ quota }: State, now: number) {
	let at = nextAt(quota);
	if (quota.staleAt !== undefined && quota.staleAt > now) at = Math.min(at, quota.staleAt);
	for (const { resetAt } of quota.data ?? []) {
		if (resetAt === undefined || resetAt <= now) continue;
		const midnight = new Date(now);
		midnight.setHours(24, 0, 0, 0);
		at = Math.min(at, resetAt, midnight.getTime());
	}
	return at;
}

// The caller owns the official file/provider guard and the widget. Quota owns only
// this session's jobs and deadlines. The caller forwards only Codex settle events.
export function monitor(ctx: ExtensionContext, render: () => void, supported: QuotaGuard) {
	let offline = !online();
	let started = false;
	let stopped = false;
	let timer: NodeJS.Timeout | undefined;
	let configured = false;
	const allowedHost: QuotaGuard = tag => interactive(ctx) && supported(tag);

	function storedLogin() {
		if (!online() || !permits(allowedHost)) return false;
		try {
			const status = ctx.modelRegistry.getProviderAuthStatus(CODEX);
			return status.configured && status.source === "stored";
		} catch { return false; }
	}
	const quota = poll(async (signal, bind) => {
		configured = storedLogin();
		const registry = ctx.modelRegistry;
		return loadQuota(registry, signal, tag => allowedHost(tag) && ctx.modelRegistry === registry, bind);
	}, changed);

	function state(): State { return { quota: quota.snapshot, offline }; }
	function redraw() {
		try { render(); } catch { /* The UI may already be gone. */ }
	}
	function retire() {
		clearTimeout(timer);
		timer = undefined;
		quota.stop();
	}
	function allowed() {
		if (!started || stopped || offline) return false;
		if (interactive(ctx) && online()) return true;
		offline = true;
		retire();
		redraw();
		return false;
	}
	function changed() {
		if (!allowed()) return;
		const now = Date.now();
		const at = deadline(state(), now);
		clearTimeout(timer);
		timer = Number.isFinite(at) ? setTimeout(tick, Math.max(1, Math.min(2_147_483_647, at - now))).unref() : undefined;
		redraw();
	}
	function tick() {
		if (!allowed()) return;
		if (!quota.due(Date.now())) changed();
	}
	return {
		state,
		start() {
			if (started || stopped) return;
			started = true;
			if (offline) { retire(); redraw(); }
			else tick();
		},
		accountChanged() { if (allowed()) quota.reset(); },
		credentialsChanged() {
			// A new login for the same member can unblock a 401 without a switch.
			if (allowed() && !quota.snapshot.loading && quota.snapshot.problem?.code === "login") quota.reset();
		},
		settled() {
			if (!allowed()) return;
			// Native login need not trigger an account event. Probe only cached availability.
			if (quota.snapshot.problem?.code === "login" && !configured && storedLogin()) quota.reset();
			else quota.refresh("settled");
		},
		manual() { return allowed() ? quota.refresh("manual") : "skip" as const; },
		stop() { stopped = true; retire(); },
	};
}
export type Monitor = ReturnType<typeof monitor>;
