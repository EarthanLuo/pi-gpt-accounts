import assert from "node:assert/strict";
import test from "node:test";
import { parseQuota, type QuotaWindow } from "../src/quota/data.ts";
import { blockedUntil, decide, expired, failure, invalidate, manualAt, nextAt, rebase, success, type Snapshot } from "../src/quota/policy.ts";
import { now } from "./quota-core-helpers.ts";

const weekly = { limit_window_seconds: 604800, used_percent: 100 };
const parse = (primary_window: unknown, secondary_window?: unknown, at = now) =>
	parseQuota({ rate_limit: { primary_window, secondary_window } }, at);
const windows = (resetAt?: number): QuotaWindow[] => [{ slot: "primary", seconds: weekly.limit_window_seconds, remaining: 5, resetAt }];
const initial = { attempt: { at: now, reason: "startup" as const } };

test("quota keeps real durations, slot identity, ties and fractional usage; ignores unrelated shapes", () => {
	assert.deepEqual(parse(weekly), [{ slot: "primary", seconds: 604800, remaining: 0 }]);
	assert.deepEqual(parse(weekly, { limit_window_seconds: 18000, used_percent: 99.5 }), [
		{ slot: "secondary", seconds: 18000, remaining: 0.5 },
		{ slot: "primary", seconds: 604800, remaining: 0 },
	]);
	assert.deepEqual(parse(weekly, { ...weekly, used_percent: 0 }).map(w => [w.slot, w.remaining]), [
		["primary", 0], ["secondary", 100],
	]);
	for (const value of [0, -1, 1.5, Infinity, "604800", 2 ** 53]) {
		assert.deepEqual(parse({ ...weekly, limit_window_seconds: value }), []);
	}
	for (const value of [null, -1, 101, "0", NaN]) assert.deepEqual(parse({ ...weekly, used_percent: value }), []);
	for (const payload of [null, [], { rate_limit: [weekly] }, { additional_rate_limits: [{ rate_limit: { primary_window: weekly } }] }]) {
		assert.deepEqual(parseQuota(payload, now), []);
	}
});

test("prefers a plausible absolute reset even when elapsed; otherwise bounds and marks relative resets", () => {
	const past = parse({ ...weekly, reset_at: now / 1000 - 1, reset_after_seconds: 3600 })[0];
	assert.equal(past.resetAt, now - 1000);
	assert.equal(past.estimated, undefined);
	for (const reset_at of [null, now, now / 1000 + 0.5, "1961625600", 0, Infinity, now / 1000 + 400 * 86400]) {
		const fallback = parse({ ...weekly, reset_at, reset_after_seconds: 0 })[0];
		assert.equal(fallback.resetAt, now);
		assert.equal(fallback.estimated, true);
	}
	assert.equal(parse({ ...weekly, reset_after_seconds: 604800 })[0].resetAt, now + 604800_000);
	for (const delay of [-1, 0.5, 604801, "0", Infinity, NaN]) {
		assert.equal(parse({ ...weekly, reset_after_seconds: delay })[0].resetAt, undefined);
	}
	assert.equal(parse({ ...weekly, reset_after_seconds: 1 }, undefined, 8.64e15)[0].resetAt, undefined);
});

test("success schedules reset, staleness and overdue backoff, and compares visible data", () => {
	const data = windows(now + 20_000);
	const s = success(initial, data, now);
	assert.deepEqual(s.next, { at: now + 20_000, reason: "reset" });
	assert.deepEqual(success(initial, windows(now + 1), now).next, { at: now + 15_000, reason: "reset" });
	assert.equal(expired(s, now + 599_999), false);
	assert.equal(expired(s, now + 600_000), true);
	assert.equal(expired(s, now - 1), true);
	assert.equal(s.changed, undefined);
	const overdue = success(s, windows(now + 20_000), now + 20_000);
	assert.deepEqual(overdue.next, { at: now + 80_000, reason: "retry" });
	assert.equal(overdue.changed, false);
	const again = success(overdue, data, now + 80_000);
	assert.deepEqual(again.next, { at: now + 200_000, reason: "retry" });
	assert.equal(decide(again, now + 180_000, "settled"), "skip");
	const fourth = success({ ...again, failures: 3 }, data, now + 200_000);
	assert.deepEqual(fourth.next, { at: now + 500_000, reason: "periodic" });
	assert.equal(decide(fourth, now + 260_000, "settled"), "skip");
	const recovered = success(again, windows(now + 900_000), now + 200_000);
	assert.equal(recovered.failures, 0);
	assert.equal(recovered.changed, true);
});

test("manual, scheduled, settled and account eligibility are pure and exact at boundaries", () => {
	const s = success(initial, windows(now + 400_000), now);
	const copy = structuredClone(s);
	assert.equal(manualAt(s), now + 15_000);
	assert.equal(decide(s, now + 14_999, "manual"), "cooldown");
	assert.equal(decide(s, now + 15_000, "manual"), "started");
	assert.equal(decide(s, now + 299_999, "periodic"), "skip");
	assert.equal(decide(s, now + 300_000, "periodic"), "started");
	assert.equal(decide(s, now + 59_999, "settled"), "skip");
	assert.equal(decide(s, now + 60_000, "settled"), "started");
	assert.equal(decide({ ...s, loading: true }, now + 300_000, "manual"), "joined");
	const account = invalidate(s, now);
	assert.equal(decide(account, now + 149, "manual"), "scheduled");
	assert.equal(decide(account, now + 150, "account"), "started");
	assert.equal(manualAt(account), now + 150);
	assert.deepEqual(s, copy);
});

test("account bursts coalesce and gradually restore the normal minimum gap", () => {
	let s: Snapshot<QuotaWindow[]> = invalidate(initial, now);
	for (const delay of [1000, 2000, 4000, 8000, 15_000, 15_000]) {
		const at = s.next!.at;
		assert.equal(invalidate(s, at - 1), s);
		const loaded = success({ ...s, attempt: { reason: "account", at } }, windows(at + 60_000), at);
		s = invalidate(loaded, at + 10);
		assert.equal(s.next?.at, at + delay);
		assert.equal(s.data, undefined);
	}
});

test("failure clears values, bounds backoff, pauses selected codes and honors server deadlines", () => {
	let s = success(initial, windows(), now);
	for (const delay of [1, 2, 4, 8, 15, 15]) {
		s = failure(s, { code: "network" }, now);
		assert.equal(s.next?.at, now + delay * 60_000);
		assert.equal(s.data, undefined);
		assert.equal(s.checkedAt, undefined);
	}
	for (const code of ["login", "offline", "unsupported"] as const) {
		assert.equal(failure(s, { code }, now).next, undefined);
	}
	assert.equal(failure(s, { code: "changed" }, now).next?.at, now + 15_000);
	assert.equal(nextAt(failure(s, { code: "rate", retryAt: Infinity }, now)), Infinity);
	const rate = failure(s, { code: "rate", status: 429, retryAt: now + 900_001, absolute: true }, now);
	assert.equal(rate.blockedUntil, now + 900_000);
	assert.equal(rate.retryDate, now + 900_001);
	assert.equal(blockedUntil(rate), now + 900_001);
	assert.equal(nextAt(rate), now + 900_001);
	assert.equal(decide(invalidate(rate, now), now + 900_000, "manual"), "cooldown");
	assert.equal(decide(rate, now + 900_001, "manual"), "started");
});

test("clock rebasing preserves recorded time, does not delay absolute reset or renew stale data", () => {
	const s = success(initial, windows(now + 30_000), now);
	const forward = rebase(s, 10_000);
	assert.equal(forward.next?.at, s.next?.at);
	assert.equal(forward.staleAt, s.staleAt);
	assert.deepEqual(forward.attempt, { ...initial.attempt, adjustedAt: now + 10_000 });
	const backward = rebase(s, -3600_000);
	assert.equal(backward.checkedAt, now);
	assert.equal(backward.data?.[0].resetAt, s.data?.[0].resetAt);
	assert.equal(backward.staleAt, now - 3000_000);
	assert.equal(expired(backward, now - 3600_000), true);
});
