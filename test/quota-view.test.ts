import assert from "node:assert/strict";
import test from "node:test";
import { parseQuota } from "../src/quota/data.ts";
import type { State } from "../src/quota/monitor.ts";
import { details, statusLines } from "../src/quota/view.ts";

const now = new Date(2030, 11, 30, 12).getTime();
const weekly = { limit_window_seconds: 604800, used_percent: 32, reset_at: new Date(2031, 0, 4, 9, 15).getTime() / 1000 };
const lines = (state: State, at = now) => statusLines(state, at, { fg: (_, text) => text });

test("use the actual plan windows, preserving local dates, estimated resets and elapsed boundaries", () => {
	const data = parseQuota({ rate_limit: { primary_window: weekly } }, now);
	const state = { quota: { data } };
	assert.equal(lines(state)[0], "GPT week left 68% ↻ 01/04 09:15");
	assert.match(details(state, now).rows.join(), /2031-01-04 09:15:00 UTC[+-]\d\d:\d\d \(reset\)/);
	const short = { limit_window_seconds: 18000, used_percent: 99.8, reset_after_seconds: 3600 };
	const both = { quota: { data: parseQuota({ rate_limit: { primary_window: weekly, secondary_window: short } }, now) } };
	assert.match(lines(both)[0], /5h left <1% ↻ ~13:00.+week left 68%/);
	assert.equal(lines(both).at(-1), "GPT 5h <1%  week 68%");
	const end = now + 3600_000;
	assert.equal(details(both, end).status, "Pending");
	assert.match(lines(both, end)[0], /Pending.+68%/);
	assert.doesNotMatch(lines(both, end).join() + details(both, end).rows.join(), /<1%|100%/);
});

test("partial values, true zero and missing reset times are different, even for equal windows", () => {
	const data = parseQuota({ rate_limit: {
		primary_window: { limit_window_seconds: 3600, used_percent: 0.1 },
		secondary_window: { limit_window_seconds: 3600, used_percent: 100 },
	} }, now);
	const state = { quota: { data } };
	assert.match(lines(state).at(-1)!, /primary 1h <100%  secondary 1h 0%/);
	assert.match(details(state, now).rows.join(), /reset time unknown/);
});

test("both views hide stale or unavailable data; only the accounts menu is offered", () => {
	const data = parseQuota({ rate_limit: { primary_window: weekly } }, now);
	for (const state of [
		{ quota: { data, staleAt: now } }, { quota: { data, checkedAt: now + 1 } }, { quota: { data }, offline: true },
		{ quota: { data, problem: { code: "login" } } }, { quota: { data, problem: { code: "unsupported" } } },
	] satisfies State[]) {
		assert.doesNotMatch(lines(state).join() + details(state, now).rows.join(), /68%|\/quota|\/login/);
	}
	assert.match(lines({ quota: { problem: { code: "login" } } })[0], /Login required \/gpt/);
	const limited: State = { quota: { problem: { code: "rate", status: 429 }, blockedUntil: now + 60_000 } };
	assert.match(lines(limited)[0], /Rate limited/);
	assert.match(details(limited, now).rows.join(), /HTTP 429.*Manual retry after/);
});
