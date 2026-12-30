import type { QuotaWindow } from "./data.ts";
import { decide, failure, invalidate, manualAt, nextAt, rebase, success, type Snapshot, type Trigger } from "./policy.ts";
import { SourceError } from "./sources.ts";

type Load = (signal: AbortSignal, bind: (scope: string) => void) => Promise<QuotaWindow[]>;

// Job identity, not AbortSignal cooperation, controls delivery.
export function poll(load: Load, changed: () => void) {
	let snapshot: Snapshot<QuotaWindow[]> = { next: { at: 0, reason: "startup" } };
	let stopped = false;
	let scope: string | undefined;
	let active: { controller: AbortController; timeout: NodeJS.Timeout } | undefined;
	let offset = Date.now() - performance.now();

	function align(now: number) {
		const current = now - performance.now();
		if (Math.abs(current - offset) < 1000) return false;
		snapshot = rebase(snapshot, Math.round(current - offset));
		offset = current;
		if (snapshot.next) snapshot.next = {
			...snapshot.next, at: Math.max(snapshot.next.at, manualAt({ ...snapshot, retryDate: undefined })),
		};
		return true;
	}

	function cancel() {
		const job = active;
		active = undefined;
		if (!job) return;
		clearTimeout(job.timeout);
		job.controller.abort();
	}

	function refresh(reason: Trigger) {
		if (stopped) return "skip";
		const at = Date.now();
		const clockChanged = align(at);
		const decision = decide(snapshot, at, reason);
		if (decision !== "started") {
			if (clockChanged) changed();
			return decision;
		}
		const controller = new AbortController();
		function finish(result: { data: QuotaWindow[] } | { error: unknown }) {
			if (active?.controller !== controller) return;
			clearTimeout(active.timeout);
			active = undefined;
			const now = Date.now();
			align(now);
			if ("data" in result) snapshot = success(snapshot, result.data, now);
			else {
				const { code, retryAt, status, absolute } = result.error instanceof SourceError ? result.error : new SourceError("network");
				snapshot = failure(snapshot, { code, retryAt, status, absolute }, now);
			}
			changed();
		}
		// Bound the entire operation, including Pi's non-cancellable auth resolution.
		const timeout = setTimeout(() => {
			const error = new SourceError("timeout");
			controller.abort(error);
			finish({ error });
		}, 10_000).unref();
		active = { controller, timeout };
		snapshot = { ...snapshot, loading: true, attempt: { reason, at }, next: undefined };
		changed();
		if (active?.controller !== controller) return decision;
		function bind(key: string) {
			if (active?.controller !== controller || key === scope) return;
			scope = key;
			if (snapshot.data === undefined) return;
			snapshot = { attempt: snapshot.attempt, loading: true };
			changed();
		}
		try {
			void load(controller.signal, bind).then(data => finish({ data }), error => finish({ error }));
		} catch (error) { finish({ error }); }
		return decision;
	}

	return {
		get snapshot() { return snapshot; },
		refresh,
		due(now: number) {
			if (stopped) return false;
			align(now);
			return !!snapshot.next && now >= nextAt(snapshot) && refresh(snapshot.next.reason) === "started";
		},
		reset() {
			if (stopped) return;
			const now = Date.now();
			const clockChanged = align(now);
			const next = invalidate(snapshot, now);
			if (next === snapshot && !clockChanged) return;
			snapshot = next;
			scope = undefined;
			cancel();
			changed();
		},
		stop() { stopped = true; snapshot = {}; scope = undefined; cancel(); },
	};
}
