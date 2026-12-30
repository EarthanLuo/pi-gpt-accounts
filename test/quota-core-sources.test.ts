import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import test from "node:test";
import { loadQuota, SourceError } from "../src/quota/sources.ts";
import { baseUrl, flush, host, now, ok, sample, token } from "./quota-core-helpers.ts";

const signal = () => new AbortController().signal;

test("sends only official usage headers using registry OAuth, and timestamps relative resets at receipt", async t => {
	const caller = signal();
	const h = host(t, (_, init) => {
		assert.equal(init.signal, caller);
		assert.equal(init.redirect, "error");
		assert.equal(init.credentials, "omit");
		assert.deepEqual(Object.fromEntries(new Headers(init.headers)), {
			accept: "application/json", authorization: `Bearer ${h.settings.key}`, "chatgpt-account-id": "fixture-workspace",
		});
		h.jump(1000);
		return Response.json({ rate_limit: { primary_window: { limit_window_seconds: 3600, used_percent: 27, reset_after_seconds: 2 } } });
	});
	h.settings.status = { configured: false }; // Native login may precede the registry's availability refresh.
	h.r.getProviderAuth = async () => ({ ...h.auth(), auth: { apiKey: h.settings.key, baseUrl, headers: { "X-Private": "never forwarded" } } });
	const scopes: string[] = [];
	assert.deepEqual(await loadQuota(h.registry, caller, ok, key => scopes.push(key)), [
		{ slot: "primary", seconds: 3600, remaining: 73, resetAt: now + 3000, estimated: true },
	]);
	assert.equal(scopes.length, 1);
	assert.notEqual(scopes[0], h.settings.key);
	assert.equal(h.calls.length, 1);
});

test("denies unsupported hosts, thrown guards and nonstored overrides before resolving credentials", async t => {
	const h = host(t);
	for (const supported of [() => false, () => { throw new Error("private host detail"); }]) {
		await assert.rejects(loadQuota(h.registry, signal(), supported), { code: "unsupported", message: "unsupported" });
	}
	for (const source of ["environment", "runtime", "configured"]) {
		h.settings.status.source = source;
		await assert.rejects(loadQuota(h.registry, signal(), ok), { code: "login" });
	}
	assert.equal(h.resolutions.length, 0);
	assert.equal(h.calls.length, 0);
});

test("checks the host again after auth and immediately before transport; revoked results never dispatch", async t => {
	const h = host(t);
	let allowed = true;
	const gate = Promise.withResolvers<unknown>();
	h.r.getProviderAuth = () => gate.promise;
	const request = loadQuota(h.registry, signal(), () => allowed);
	allowed = false;
	gate.resolve(h.auth());
	await assert.rejects(request, { code: "unsupported" });

	allowed = true;
	await assert.rejects(loadQuota(h.registry, signal(), () => allowed, () => { allowed = false; }), { code: "unsupported" });
	allowed = true;
	h.r.getProviderAuth = async () => {
		h.settings.status.source = "runtime";
		return h.auth();
	};
	await assert.rejects(loadQuota(h.registry, signal(), () => allowed), { code: "login" });
	assert.equal(h.calls.length, 0);
});

test("a stale registry resolution cannot dispatch or publish between file observations", async t => {
	const h = host(t);
	const gate = Promise.withResolvers<unknown>();
	h.r.getProviderAuth = () => gate.promise;
	let current = true;
	const guard = (tag?: string) => tag === undefined || current;
	const pending = loadQuota(h.registry, signal(), guard);
	current = false; // Another window has changed the current slot during auth.
	gate.resolve(h.auth());
	await assert.rejects(pending, { code: "changed" });
	assert.equal(h.calls.length, 0);
	let checks = 0;
	await assert.rejects(loadQuota(h.registry, signal(), tag => !tag || ++checks === 1), { code: "changed" });
	assert.equal(h.calls.length, 1);
	assert.equal(checks, 2);
});

test("sends nothing for bad token claims, wrong auth source, mismatched endpoints or auth faults", async t => {
	const h = host(t);
	for (const apiKey of ["opaque", "", token(""), token("fixture\n123"), token("fixture", "rev", "https://example.test"), `${token()}\rinjected`]) {
		h.settings.key = apiKey;
		await assert.rejects(loadQuota(h.registry, signal(), ok), { code: "login" });
	}
	h.settings.key = token();
	h.r.getProviderAuth = async () => ({ ...h.auth(), source: "API key" });
	await assert.rejects(loadQuota(h.registry, signal(), ok), { code: "login" });
	h.r.getProviderAuth = async () => ({ ...h.auth(), auth: { apiKey: token(), baseUrl: `${baseUrl}/` } });
	await assert.rejects(loadQuota(h.registry, signal(), ok), { code: "unsupported" });
	h.r.getProviderAuth = async () => { throw new Error("credential and remote error body"); };
	await assert.rejects(loadQuota(h.registry, signal(), ok), { code: "login", message: "login" });
	assert.equal(h.calls.length, 0);
});

test("normalizes HTTP class, date forms, long delays and diagnostics without reading an error body", async t => {
	let response: Response;
	const h = host(t, () => response);
	for (const [status, code, retryAfter, retryAt, absolute] of [
		[401, "login", "", 0, false], [403, "login", "", 0, false], [302, "http", "", 0, false], [404, "http", "", 0, false],
		[429, "rate", " 15 ", now + 15_000, false], [503, "service", new Date(now + 5000).toUTCString(), now + 5000, true],
		[503, "service", "Wednesday, 06-Nov-75 08:49:37 GMT", Date.UTC(2075, 10, 6, 8, 49, 37), true],
		[503, "service", "Sat Feb 28 12:01:00 2032", now + 60_000, true],
		[429, "rate", "9".repeat(400), Infinity, false], [429, "rate", "-5", 0, false], [429, "rate", "2035-12-12", 0, false],
	] as const) {
		let cancelled = 0;
		const body = new ReadableStream({ cancel() { cancelled++; } }, { highWaterMark: 0 });
		response = new Response(body, { status, headers: { "Retry-After": retryAfter } });
		await assert.rejects(loadQuota(h.registry, signal(), ok), error => {
			assert.ok(error instanceof SourceError);
			assert.deepEqual([error.code, error.status, error.retryAt, error.absolute, error.message, error.cause],
				[code, status, retryAt, absolute, code, undefined]);
			return true;
		});
		assert.equal(cancelled, 1);
	}
	assert.equal(h.resolutions.length, h.calls.length);
});

test("rejects redirected and oversized bodies, including a dishonest or missing content length", async t => {
	let response: Response;
	const h = host(t, () => response);
	for (const length of ["1048576", "1", undefined]) {
		let cancelled = 0;
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new Uint8Array(150 * 1024));
				controller.enqueue(new Uint8Array(150 * 1024));
			},
			cancel() { cancelled++; },
		});
		response = new Response(stream, { headers: length ? { "Content-Length": length } : undefined });
		await assert.rejects(loadQuota(h.registry, signal(), ok), { code: "invalid" });
		assert.equal(cancelled, 1);
		assert.equal(stream.locked, false);
	}
	response = sample();
	Object.defineProperty(response, "redirected", { value: true });
	await assert.rejects(loadQuota(h.registry, signal(), ok), { code: "invalid" });
	assert.equal(response.bodyUsed, true);
	assert.equal(h.resolutions.length, h.calls.length);
});

test("stream errors, invalid JSON/UTF-8 and empty responses remain distinct and redacted", async t => {
	let response: Response | undefined;
	const h = host(t, () => {
		if (!response) throw new Error("private network error");
		return response;
	});
	for (const [body, code] of [
		[new ReadableStream<Uint8Array>({ pull() { throw new Error("private stream error"); } }), "network"],
		["private non-JSON", "invalid"], [new Uint8Array([0xff]), "invalid"], ["{}", "empty"], ["", "empty"], [null, "empty"],
	] as const) {
		response = new Response(body);
		await assert.rejects(loadQuota(h.registry, signal(), ok), { code, message: code });
	}
	response = undefined;
	await assert.rejects(loadQuota(h.registry, signal(), ok), { code: "network", message: "network" });
	assert.equal(h.resolutions.length, h.calls.length);
});

test("decodes valid split UTF-8 and aborts a blocked reader without leaking listeners or raw reason", async t => {
	let response: Response;
	const h = host(t, () => response);
	const bytes = new TextEncoder().encode('{"ignored":"€","rate_limit":{"primary_window":{"limit_window_seconds":600,"used_percent":25}}}');
	const split = bytes.indexOf(0xe2) + 1;
	response = new Response(new ReadableStream({ start(stream) {
		stream.enqueue(bytes.slice(0, split));
		stream.enqueue(bytes.slice(split));
		stream.close();
	} }));
	assert.equal((await loadQuota(h.registry, signal(), ok))[0].remaining, 75);
	let cancelled = 0;
	const stream = new ReadableStream({ cancel() { cancelled++; } });
	response = new Response(stream);
	const controller = new AbortController();
	const pending = loadQuota(h.registry, controller.signal, ok);
	await flush();
	assert.equal(stream.locked, true);
	controller.abort(new DOMException("private timeout reason", "TimeoutError"));
	await assert.rejects(pending, { code: "timeout", message: "timeout" });
	assert.equal(cancelled, 1);
	assert.equal(stream.locked, false);
	assert.equal(getEventListeners(controller.signal, "abort").length, 0);
	assert.equal(h.resolutions.length, 3);
});

test("authorizations waiting on a hung registry are abortable and cannot reuse the retired result", async t => {
	const h = host(t);
	const gate = Promise.withResolvers<unknown>();
	const prior = new AbortController();
	const waiter = new AbortController();
	let resolutions = 0;
	h.r.getProviderAuth = () => ++resolutions === 1 ? gate.promise : Promise.resolve(h.auth());
	const first = loadQuota(h.registry, prior.signal, ok);
	const second = loadQuota(h.registry, waiter.signal, ok);
	waiter.abort(new DOMException("private reason", "TimeoutError"));
	await assert.rejects(second, { code: "timeout", message: "timeout" });
	assert.equal(resolutions, 1);
	assert.equal(getEventListeners(waiter.signal, "abort").length, 0);
	prior.abort();
	gate.resolve(h.auth());
	await assert.rejects(first, { code: "network" });
	assert.equal(h.calls.length, 0);
	await loadQuota(h.registry, signal(), ok);
	assert.equal(resolutions, 3);
	assert.equal(h.calls.length, 1);
});
