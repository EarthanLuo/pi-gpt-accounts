import assert from "node:assert/strict";
import test from "node:test";
import { monitor, type Monitor } from "../src/quota/monitor.ts";
import { blockedUntil, expired, nextAt } from "../src/quota/policy.ts";
import { flush, host, now, ok, sample, token } from "./quota-core-helpers.ts";

test("starts once, joins overlap, polls periodically and settles only after one minute", async t => {
	const first = Promise.withResolvers<Response>();
	const h = host(t, () => h.calls.length === 1 ? first.promise : sample(h.calls.length === 2 ? 32 : 81));
	const m = monitor(h.ctx, () => {}, ok);
	assert.equal(m.manual(), "skip");
	assert.equal(h.calls.length + h.timers.size, 0);
	m.start(); m.start();
	assert.equal(m.manual(), "joined");
	await flush();
	assert.equal(h.calls.length, 1);
	first.resolve(sample());
	await flush();
	assert.equal(m.state().quota.data?.[0].remaining, 68);
	assert.equal(m.state().quota.next?.at, now + 300_000);
	assert.equal(m.manual(), "cooldown");
	await h.advance(59_999);
	m.settled();
	assert.equal(h.resolutions.length, 2);
	await h.advance(1);
	m.settled(); m.settled();
	assert.equal(m.manual(), "joined");
	await flush();
	assert.equal(m.state().quota.attempt?.reason, "settled");
	assert.equal(m.state().quota.changed, false);
	await h.advance(299_999);
	assert.equal(h.calls.length, 2);
	await h.advance(1);
	assert.equal(h.calls.length, 3);
	assert.equal(m.state().quota.attempt?.reason, "periodic");
	assert.equal(m.state().quota.changed, true);
	m.stop();
	assert.equal(h.timers.size, 0);
});

test("reset boundary advances the network poll; an elapsed reset retries without a settle storm", async t => {
	const h = host(t, () => sample(100, now / 1000 + 60));
	const m = monitor(h.ctx, () => {}, ok);
	m.start();
	await h.advance(59_999);
	assert.equal(h.calls.length, 1);
	await h.advance(1);
	assert.equal(m.state().quota.attempt?.reason, "reset");
	assert.deepEqual(m.state().quota.next, { at: now + 120_000, reason: "retry" });
	await h.advance(59_999);
	for (let i = 0; i < 20; i++) m.settled();
	assert.equal(h.calls.length, 2);
	await h.advance(1);
	assert.equal(h.calls.length, 3);
	assert.deepEqual(m.state().quota.next, { at: now + 240_000, reason: "retry" });
	m.stop();
});

test("a local midnight wake redraws without sending a usage request", async t => {
	const midnight = new Date(2032, 2, 14).getTime();
	const h = host(t, () => sample(32, (midnight + 3600_000) / 1000));
	h.jump(midnight - 2000 - now);
	let renders = 0;
	const m = monitor(h.ctx, () => { renders++; }, ok);
	m.start();
	await h.advance(1999);
	const before = renders;
	await h.advance(1);
	assert.equal(renders, before + 1);
	assert.equal(h.calls.length, 1);
	assert.equal(h.resolutions.length, 2);
	m.stop();
});

test("account changes cancel the prior job, clear cache, coalesce bursts and reject an uncooperative old response", async t => {
	const late = Promise.withResolvers<Response>();
	const h = host(t, () => h.calls.length === 2 ? late.promise : sample(h.calls.length === 1 ? 32 : 81));
	const m = monitor(h.ctx, () => {}, ok);
	m.start();
	await h.advance(60_000);
	m.settled(); await flush();
	assert.equal(m.state().quota.data?.[0].remaining, 68);
	h.settings.key = token("fixture-new-workspace");
	m.accountChanged();
	assert.equal(h.calls[1].init.signal?.aborted, true);
	assert.equal(m.state().quota.data, undefined);
	assert.equal(m.manual(), "scheduled");
	const next = m.state().quota.next;
	for (let i = 0; i < 10; i++) { await h.advance(10); m.accountChanged(); }
	assert.equal(m.state().quota.next, next);
	await h.advance(49);
	assert.equal(h.calls.length, 2);
	await h.advance(1);
	assert.equal(new Headers(h.calls[2].init.headers).get("chatgpt-account-id"), "fixture-new-workspace");
	assert.equal(m.state().quota.data?.[0].remaining, 19);
	assert.equal(m.state().quota.changed, undefined);
	let discarded = 0;
	late.resolve(new Response(new ReadableStream({ cancel() { discarded++; } })));
	await flush();
	assert.equal(discarded, 1);
	assert.equal(h.resolutions.length, 5);
	assert.equal(m.state().quota.data?.[0].remaining, 19);
	m.accountChanged();
	assert.deepEqual(m.state().quota.next, { at: now + 61_150, reason: "account" });
	m.stop();
});

test("silent workspace and same-workspace token replacement reject outstanding successful responses", async t => {
	for (const [name, key] of [["workspace", token("fixture-new-workspace")], ["token only", token("fixture-workspace", "rotated")]]) {
		await t.test(name, async sub => {
			const late = Promise.withResolvers<Response>();
			const h = host(sub, () => late.promise);
			const m = monitor(h.ctx, () => {}, ok);
			m.start(); await flush();
			assert.equal(h.calls.length, 1);
			h.settings.key = key;
			late.resolve(sample()); await flush();
			assert.equal(m.state().quota.problem?.code, "changed");
			assert.equal(m.state().quota.data, undefined);
			assert.equal(nextAt(m.state().quota), now + 15_000);
			assert.equal(h.resolutions.length, 2);
			m.stop();
		});
	}
});

test("a newly observed token clears old cached values before starting the next HTTP request", async t => {
	const stalled = Promise.withResolvers<Response>();
	let m: Monitor;
	const h = host(t, () => {
		if (h.calls.length === 1) return sample();
		assert.equal(m.state().quota.data, undefined);
		return stalled.promise;
	});
	m = monitor(h.ctx, () => {}, ok);
	m.start(); await h.advance(15_000);
	assert.equal(m.state().quota.data?.[0].remaining, 68);
	h.settings.key = token("fixture-workspace", "rotated");
	assert.equal(m.manual(), "started");
	await flush();
	assert.equal(m.state().quota.loading, true);
	assert.equal(m.state().quota.data, undefined);
	assert.equal(h.calls.length, 2);
	stalled.resolve(sample(70)); await flush();
	assert.equal(m.state().quota.data?.[0].remaining, 30);
	assert.equal(m.state().quota.changed, undefined);
	assert.doesNotMatch(JSON.stringify(m.state()), /fixture|Bearer|rotated/);
	m.stop();
});

test("server cooldown survives account invalidation; network errors clear numbers and use redacted backoff", async t => {
	const h = host(t, () => {
		if (h.calls.length === 1) return sample();
		if (h.calls.length === 2) return new Response("private error body", { status: 429, headers: { "Retry-After": "180" } });
		throw new Error("private network detail");
	});
	const m = monitor(h.ctx, () => {}, ok);
	m.start(); await h.advance(15_000);
	assert.equal(m.manual(), "started"); await flush();
	assert.equal(m.state().quota.data, undefined);
	assert.equal(m.state().quota.problem?.code, "rate");
	assert.equal(m.state().quota.problem?.status, 429);
	m.accountChanged();
	assert.equal(blockedUntil(m.state().quota), now + 195_000);
	await h.advance(179_999);
	assert.equal(m.manual(), "cooldown");
	assert.equal(h.calls.length, 2);
	await h.advance(1);
	assert.equal(h.calls.length, 3);
	assert.equal(m.state().quota.attempt?.reason, "account");
	assert.equal(m.state().quota.problem?.code, "network");
	assert.equal(nextAt(m.state().quota), now + 255_000);
	assert.doesNotMatch(JSON.stringify(m.state()), /private/);
	m.stop();
});

test("offline and noninteractive starts are inert; changing to offline cancels a stalled stream", async t => {
	let cancelled = 0;
	const h = host(t, () => new Response(new ReadableStream({ cancel() { cancelled++; } })));
	for (const mode of ["rpc", "print", "json", "tui"]) {
		h.context.mode = mode;
		h.context.hasUI = mode !== "tui";
		const hidden = monitor(h.ctx, () => {}, ok);
		hidden.start();
		assert.equal(hidden.manual(), "skip");
		hidden.stop();
	}
	h.context.hasUI = true;
	for (const [key, value] of [["PI_OFFLINE", " YeS "], ["PI_SUBAGENT_CHILD", "1"]]) {
		process.env[key] = value;
		const idle = monitor(h.ctx, () => {}, ok);
		idle.start(); idle.accountChanged(); idle.settled();
		assert.equal(idle.state().offline, true);
		assert.equal(idle.manual(), "skip");
		assert.equal(h.resolutions.length + h.calls.length + h.timers.size, 0);
		idle.stop();
		delete process.env[key];
	}
	const m = monitor(h.ctx, () => {}, ok);
	m.start(); await flush();
	process.env.PI_OFFLINE = "true";
	m.settled(); m.accountChanged();
	await h.advance(3600_000);
	assert.equal(cancelled, 1);
	assert.equal(h.calls[0].init.signal?.aborted, true);
	assert.equal(h.timers.size, 0);
	assert.equal(m.state().offline, true);
	assert.deepEqual(m.state().quota, {});
	delete process.env.PI_OFFLINE;
	assert.equal(m.manual(), "skip");
	assert.equal(h.calls.length, 1);
	m.stop();
});

test("unsupported pauses without native auth; native sign-in can resume a paused login on settle", async t => {
	const h = host(t);
	let supported = false;
	const get = h.r.getProviderAuth;
	h.r.getProviderAuth = provider => h.settings.status.configured ? get(provider) : Promise.resolve(undefined);
	h.settings.status = { configured: false };
	const m = monitor(h.ctx, () => {}, () => supported);
	m.start(); await h.advance(300_000);
	assert.equal(m.state().quota.problem?.code, "unsupported");
	assert.equal(h.calls.length + h.resolutions.length + h.timers.size, 0);
	supported = true;
	m.accountChanged(); await h.advance(150);
	assert.equal(m.state().quota.problem?.code, "login");
	await h.advance(300_000); m.settled(); await flush();
	assert.equal(h.calls.length + h.timers.size, 0);
	h.settings.status = { configured: true, source: "stored" };
	m.settled();
	await h.advance(149);
	assert.equal(h.calls.length, 0);
	await h.advance(1);
	assert.equal(h.calls.length, 1);
	assert.equal(h.resolutions.length, 2);
	assert.equal(m.state().quota.data?.[0].remaining, 68);
	m.stop();
});

test("same-account reauthorization wakes a paused login, but routine rotation is not a refresh trigger", async t => {
	const h = host(t, () => h.calls.length === 1 ? new Response(null, { status: 401 }) : sample());
	const m = monitor(h.ctx, () => {}, ok);
	m.start(); await flush();
	assert.equal(m.state().quota.problem?.code, "login");
	assert.equal(h.timers.size, 0);
	h.settings.key = token("fixture-workspace", "new-login");
	m.credentialsChanged(); m.credentialsChanged();
	await h.advance(150);
	assert.equal(m.state().quota.data?.[0].remaining, 68);
	h.settings.key = token("fixture-workspace", "routine");
	m.credentialsChanged(); await h.advance(30_000);
	assert.equal(h.calls.length, 2);
	m.stop();
});

test("revocation during the publication auth check cannot expose data; thrown renderer does not strand work", async t => {
	const h = host(t);
	const gate = Promise.withResolvers<unknown>();
	let supported = true;
	let resolutions = 0;
	h.r.getProviderAuth = () => ++resolutions === 2 ? gate.promise : Promise.resolve(h.auth());
	const m = monitor(h.ctx, () => { throw new Error("private stale widget"); }, () => supported);
	m.start(); await flush();
	assert.equal(h.calls.length, 1);
	assert.equal(resolutions, 2);
	supported = false;
	gate.resolve(h.auth()); await flush();
	assert.equal(m.state().quota.problem?.code, "unsupported");
	assert.equal(m.state().quota.data, undefined);
	assert.equal(h.timers.size, 0);
	supported = true;
	await h.advance(15_000);
	assert.equal(m.manual(), "started"); await flush();
	assert.equal(m.state().quota.data?.[0].remaining, 68);
	assert.equal(h.timers.size, 1);
	m.stop();
	assert.equal(h.timers.size, 0);
});

test("ten-second deadline includes hung auth; storms and replacement serialize auth without reusing old credentials", async t => {
	const h = host(t);
	const gate = Promise.withResolvers<unknown>();
	const get = h.r.getProviderAuth;
	let pending = 0;
	h.r.getProviderAuth = provider => ++pending === 1 ? gate.promise : get(provider);
	let renders = 0;
	const m = monitor(h.ctx, () => { renders++; }, ok);
	m.start();
	await h.advance(10_000);
	assert.equal(m.state().quota.problem?.code, "timeout");
	assert.equal(h.calls.length, 0);
	for (let i = 0; i < 5; i++) { m.accountChanged(); await h.advance(1500); }
	assert.equal(pending, 1);
	m.stop();
	assert.equal(h.timers.size, 0);
	const before = renders;
	const next = monitor(h.ctx, () => {}, ok);
	next.start(); await flush();
	assert.equal(pending, 1);
	h.settings.key = token("fixture-after-reload");
	gate.resolve(h.auth(token())); await flush();
	assert.equal(pending, 3);
	assert.equal(h.calls.length, 1);
	assert.equal(new Headers(h.calls[0].init.headers).get("chatgpt-account-id"), "fixture-after-reload");
	assert.equal(next.state().quota.data?.[0].remaining, 68);
	assert.equal(renders, before);
	assert.deepEqual(m.state().quota, {});
	next.stop(); m.stop();
	m.start(); m.accountChanged(); m.settled();
	assert.equal(m.manual(), "skip");
	await h.advance(3600_000);
	assert.equal(h.timers.size, 0);
	assert.equal(h.calls.length, 1);
});

test("timeout also aborts stalled HTTP, retries, and won't publish a late response after stop", async t => {
	const late = Promise.withResolvers<Response>();
	const h = host(t, () => h.calls.length === 1 ? late.promise : sample(45));
	let renders = 0;
	const m = monitor(h.ctx, () => { renders++; }, ok);
	m.start();
	await h.advance(9999);
	assert.equal(m.state().quota.loading, true);
	await h.advance(1);
	assert.equal(h.calls[0].init.signal?.aborted, true);
	assert.equal(m.state().quota.problem?.code, "timeout");
	await h.advance(60_000);
	assert.equal(m.state().quota.data?.[0].remaining, 55);
	m.stop();
	const before = renders;
	late.resolve(sample(1));
	await h.advance(300_000);
	assert.equal(renders, before);
	assert.deepEqual(m.state().quota, {});
	assert.equal(h.calls.length, 2);
	assert.equal(h.timers.size, 0);
});

test("auth verification after HTTP shares the deadline and cannot publish after timeout", async t => {
	const h = host(t);
	const gate = Promise.withResolvers<unknown>();
	const get = h.r.getProviderAuth;
	let count = 0;
	h.r.getProviderAuth = provider => ++count === 2 ? gate.promise : get(provider);
	const m = monitor(h.ctx, () => {}, ok);
	m.start();
	await h.advance(10_000);
	assert.equal(h.calls.length, 1);
	assert.equal(count, 2);
	assert.equal(h.calls[0].init.signal?.aborted, true);
	const timedOut = m.state().quota;
	assert.equal(timedOut.problem?.code, "timeout");
	gate.resolve(h.auth()); await flush();
	assert.equal(m.state().quota, timedOut);
	assert.equal(m.state().quota.data, undefined);
	m.stop();
	assert.equal(h.timers.size, 0);
});

test("teardown from a render callback prevents even the first authorization", async t => {
	const h = host(t);
	const m = monitor(h.ctx, () => m.stop(), ok);
	m.start(); await flush();
	assert.equal(m.manual(), "skip");
	assert.deepEqual(m.state().quota, {});
	assert.equal(h.resolutions.length + h.calls.length + h.timers.size, 0);
});

test("wall rollback cannot freeze periodic polls or relax manual spacing", async t => {
	const h = host(t);
	const m = monitor(h.ctx, () => {}, ok);
	m.start(); await flush();
	h.jump(-3600_000);
	assert.equal(m.manual(), "cooldown");
	assert.equal(expired(m.state().quota, Date.now()), true);
	await h.advance(14_999);
	assert.equal(m.manual(), "cooldown");
	await h.advance(1);
	assert.equal(m.manual(), "started"); await flush();
	assert.equal(h.calls.length, 2);
	h.jump(-3600_000);
	await h.advance(299_999);
	assert.equal(h.calls.length, 2);
	await h.advance(1);
	assert.equal(h.calls.length, 3);
	m.stop();
});

test("clock correction keeps HTTP dates absolute and relative cooldown monotonic", async t => {
	for (const [name, header, delay] of [["absolute date", new Date(now + 3660_000).toUTCString(), 60_000], ["relative delay", "120", 120_000]] as const) {
		await t.test(name, async sub => {
			const h = host(sub, () => h.calls.length === 1 ? new Response(null, { status: 429, headers: { "retry-after": header } }) : sample());
			const m = monitor(h.ctx, () => {}, ok);
			m.start(); await flush();
			h.jump(3600_000);
			m.settled();
			await h.advance(delay - 1);
			assert.equal(m.manual(), "cooldown");
			assert.equal(h.calls.length, 1);
			await h.advance(1);
			assert.equal(h.calls.length, 2);
			m.stop();
		});
	}
});
