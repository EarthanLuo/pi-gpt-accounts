import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { isDeepStrictEqual } from "node:util";
import lockfile from "proper-lockfile";
import { AccountError, accountStore, PROVIDER } from "../src/accounts.ts";
import { fake, fixture } from "./fixtures.ts";

const read = (path: string) => JSON.parse(readFileSync(path, "utf8"));
const same = (actual: unknown, expected: unknown) => assert.ok(isDeepStrictEqual(actual, expected), "Unexpected credential or file change");

test("existing login is main; add, switch, restart and switch back retain the newest tokens", async () => {
	const { dir, auth, path } = fixture();
	const store = accountStore(dir);
	assert.equal(store.list().active?.name, "main");
	const b = fake("workspace-B");
	await store.add("backup", b);
	same(read(path)[PROVIDER], auth[PROVIDER]);
	const [first, second] = store.list().profiles;
	await store.use(second);
	same(read(path)[PROVIDER], b);
	assert.equal(accountStore(dir).list().active?.name, "backup");
	const newer = fake("workspace-B", 2);
	writeFileSync(path, JSON.stringify({ ...read(path), [PROVIDER]: newer }));
	await store.use(first);
	same(read(path)[PROVIDER], auth[PROVIDER]);
	await store.use(second);
	same(read(path)[PROVIDER], newer);
	same(read(path).openai, auth.openai);
	assert.equal(Object.keys(read(path)).length, 3);
	for (const display of [JSON.stringify(store.list()), readFileSync(join(dir, "gpt-accounts.json"), "utf8")]) {
		assert.ok(!/fixture|workspace-|access|refresh|dummy/.test(display));
	}
});

test("expired backup: refresh failures are redacted, cannot change identity or replace the active login", async () => {
	const { dir, path } = fixture();
	const store = accountStore(dir);
	await store.add("work", fake("workspace-B"));
	const key = `pi-gpt-accounts:${store.list().profiles[1].id}`;
	writeFileSync(path, JSON.stringify({ ...read(path), [key]: fake("workspace-B", 1, 0) }));
	const [a, b] = store.list().profiles;
	assert.equal(b.status, "expired");
	const before = readFileSync(path, "utf8");
	await assert.rejects(store.use(b), /offline/i);
	await assert.rejects(store.use(b, async () => { throw new Error("secret"); }), error =>
		error instanceof AccountError && !error.message.includes("secret") && error.message.includes("reauthorize"));
	await assert.rejects(store.use(b, async () => fake("workspace-A")), AccountError);
	await assert.rejects(store.use(b, async () => fake("workspace-B", 1, undefined, "another-member")), AccountError);
	same(readFileSync(path, "utf8"), before);
	let refreshes = 0;
	const renewed = fake("workspace-B", 2);
	const use = () => accountStore(dir).use(b, async () => { refreshes++; return renewed; });
	await Promise.all([use(), use()]);
	assert.equal(refreshes, 1);
	await store.use(a);
	await store.use(b);
	same(read(path)[PROVIDER], renewed);
});

test("a pending Pi refresh wins over an older menu snapshot", async () => {
	const { dir, path } = fixture();
	const store = accountStore(dir);
	await store.add("work", fake("workspace-B"));
	const [a, b] = store.list().profiles;
	const release = await lockfile.lock(path, { stale: 30_000 });
	const switching = store.use(b);
	const rotated = fake("workspace-A", 2);
	writeFileSync(path, JSON.stringify({ ...read(path), [PROVIDER]: rotated }));
	await release();
	await switching;
	await store.use(a);
	same(read(path)[PROVIDER], rotated);
});

test("reject duplicate workspace, colliding aliases, mismatched re-login and stale destructive actions", async () => {
	const { dir, path } = fixture();
	const store = accountStore(dir);
	await store.add("second", fake("workspace-B"));
	const [a, b] = store.list().profiles;
	const before = readFileSync(path, "utf8");
	await assert.rejects(store.add("other", fake("workspace-A")), AccountError);
	for (const name of ["Main", "remove", "../x", "x\u001b[1m", "a b"]) {
		await assert.rejects(store.add(name, fake("workspace-C")), AccountError);
	}
	await assert.rejects(store.login(b, fake("workspace-C")), AccountError);
	await assert.rejects(store.login(b, fake("workspace-B", 2, undefined, "another-member")), AccountError);
	await assert.rejects(store.remove(a), AccountError);
	same(readFileSync(path, "utf8"), before);
	await store.rename(a, "daily");
	assert.equal(store.list().active?.name, "daily");
	const login = fake("workspace-B", 2);
	await store.login(b, login);
	await store.use(b);
	same(read(path)[PROVIDER], login);
	await assert.rejects(store.remove(a), /changed/);
	await store.remove(store.list().profiles[1]);
	assert.deepEqual(store.list().profiles.map(p => p.name), ["second"]);
});

test("malformed or non-OAuth data is never overwritten; native logout leaves the backup usable", async () => {
	const { dir, path } = fixture();
	const store = accountStore(dir);
	await store.add("work", fake("workspace-B"));
	const b = store.list().profiles[1];
	const data = read(path);
	for (const invalid of ["{", "[]", JSON.stringify({ [PROVIDER]: data.openai }),
		JSON.stringify({ ...data, [PROVIDER]: { ...fake("workspace-A"), accountId: "wrong" } })]) {
		writeFileSync(path, invalid);
		await assert.rejects(store.use(b), AccountError);
		same(readFileSync(path, "utf8"), invalid);
	}
	delete data[PROVIDER];
	writeFileSync(path, JSON.stringify(data));
	assert.equal(store.list().active, undefined);
	await store.use(b);
	same(read(path)[PROVIDER].accountId, "workspace-B");
});
