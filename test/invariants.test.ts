import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, utimesSync, writeFileSync } from "node:fs";
import lockfile from "proper-lockfile";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { AccountError, accountStore, PROVIDER } from "../src/accounts.ts";
import { type Action, plan } from "../src/domain.ts";
import { fake, fixture } from "./fixtures.ts";

const text = (file: string) => readFileSync(file, "utf8");
const json = (file: string) => JSON.parse(text(file));
const packed = (dir: string) => ["auth.json", "gpt-accounts.json"].map(name => text(join(dir, name))).join("\n");
const parked = (id: string) => `pi-gpt-accounts:${id}`;

async function pair() {
	const setup = fixture();
	const store = accountStore(setup.dir);
	await store.add("work", fake("workspace-B"));
	const state = store.list();
	const [a, b] = state.profiles;
	return { ...setup, store, state, a, b, labels: join(setup.dir, "gpt-accounts.json") };
}

test("first login uses Pi's empty store; expired and invalid credentials are not admitted", async () => {
	const { dir, path, auth } = fixture();
	const store = accountStore(dir);
	writeFileSync(path, JSON.stringify({ openai: auth.openai }));
	const initial = text(path);
	for (const login of [fake("A", 1, 0), { ...fake("A"), refresh: " " }, { ...fake("A"), access: "a.b" }]) {
		await assert.rejects(store.add("first", login), AccountError);
		assert.ok(initial === text(path));
	}
	const menu = store.list();
	assert.equal(menu.profiles.length, 0);
	const result = await store.add("first", fake("A"), menu);
	assert.equal(result.activated, true);
	assert.equal(store.list().active?.name, "first");
	assert.ok(json(path).openai.key === auth.openai.key);
	const after = packed(dir);
	await assert.rejects(store.add("late", fake("B"), menu), /changed/);
	assert.ok(after === packed(dir));
});

test("planner is deterministic on copied metadata; no credential, disk, clock or OAuth required", async () => {
	const { state, a, b, dir } = await pair();
	const before = packed(dir);
	const original = JSON.stringify(state);
	const actions: Action[] = [
		{ kind: "switch", target: b }, { kind: "remove", target: b }, { kind: "rename", target: a, name: "home" },
		{ kind: "login", target: b, profile: { ...b, revision: "new" } },
		{ kind: "add", profile: { ...a, name: "lab", id: "other" } },
	];
	for (const action of actions) {
		const first = plan(structuredClone(state), action);
		assert.deepEqual(first, plan(JSON.parse(original), structuredClone(action)));
		assert.ok(first.active && first.profiles.includes(first.active));
		assert.ok(!/fixture|workspace-|member-|dummy|"access"|"refresh":\s*"/.test(JSON.stringify(first)));
	}
	assert.equal(plan(state, actions[0]).active?.name, "work");
	assert.equal(plan(state, actions[1]).profiles.length, 1);
	assert.equal(plan(state, actions[2]).active?.name, "home");
	assert.ok(before === packed(dir) && JSON.stringify(state) === original);
});

test("duplicates, unsafe labels and ambiguous JSON never silently collapse on write", async () => {
	const { dir, path, labels, store, state, a, b } = await pair();
	const good = text(path);
	const data = json(path);
	for (const corrupt of [JSON.stringify({ ...data, [parked(a.id)]: fake("workspace-A", 2) }),
		`{"openai-codex":null,${good.slice(1)}`, `{"unrelated":{"x":1,"\\u0078":2},${good.slice(1)}`]) {
		writeFileSync(path, corrupt);
		const before = packed(dir);
		assert.throws(() => store.list(), AccountError);
		await assert.rejects(store.use(b, undefined, state), AccountError);
		assert.ok(before === packed(dir));
	}
	writeFileSync(path, good);
	for (const invalid of ["{", "null", "[]", ...[null, 42, "Main", "\u001b[31m", "hidden@example.invalid"].map(value =>
		JSON.stringify({ [a.id]: "main", [b.id]: value }))]) {
		writeFileSync(labels, invalid);
		const before = packed(dir);
		await assert.rejects(store.rename(b, "team", state), e => e instanceof AccountError && !e.message.includes("hidden"));
		assert.ok(before === packed(dir));
	}
});

test("rename merges fresh metadata and unrelated provider data; no-op and reject leave both files alone", async () => {
	const { dir, store, labels, state, a, b } = await pair();
	const note = { nested: ["unchanged", 'colon: and "', true] };
	writeFileSync(labels, JSON.stringify({ ...json(labels), other: note }));
	await store.rename(a, "home", state);
	await store.rename(b, "team", state);
	assert.deepEqual(json(labels).other, note);
	const next = store.list();
	assert.deepEqual(next.profiles.map(p => p.name), ["home", "team"]);
	const before = packed(dir);
	assert.equal((await store.rename(next.profiles[1], "team", next)).changed, false);
	await assert.rejects(store.rename(next.profiles[1], "Home", next), AccountError);
	assert.ok(packed(dir) === before);
	await store.remove(next.profiles[1], next);
	assert.deepEqual(json(labels).other, note);
});

test("a confirmation does not delete or overwrite a newer login or follow a different workspace member", async () => {
	const { dir, store, state, b, path } = await pair();
	await store.login(b, fake("workspace-B", 2), state);
	const renewed = packed(dir);
	await assert.rejects(store.login(b, fake("workspace-B", 3), state), /changed/);
	await assert.rejects(store.remove(b, state), /changed/);
	assert.ok(renewed === packed(dir));
	writeFileSync(path, JSON.stringify({ ...json(path), [PROVIDER]: fake("workspace-A", 1, undefined, "other-member") }));
	const external = packed(dir);
	await assert.rejects(store.use(b, undefined, state), /changed/);
	await assert.rejects(store.rename(state.active!, "wrong", state), /changed/);
	assert.ok(external === packed(dir));
});

test("a stolen lease cannot commit or release its successor before the first heartbeat", async () => {
	const { dir, store, path, b } = await pair();
	const key = parked(b.id);
	writeFileSync(path, JSON.stringify({ ...json(path), [key]: fake("workspace-B", 1, 0) }));
	const before = packed(dir);
	const lock = `${path}.lock`;
	await assert.rejects(store.use(store.list().profiles[1], async () => {
		renameSync(lock, join(dir, "former-lock"));
		mkdirSync(lock);
		return fake("workspace-B", 2);
	}), /could not be saved/);
	assert.ok(existsSync(lock) && before === packed(dir));
});

test("an almost full compact store refuses rotation before spending a refresh token", async () => {
	const { store, path, b } = await pair();
	const data = { ...json(path), [parked(b.id)]: fake("workspace-B", 1, 0), unrelated: "" };
	data.unrelated = "x".repeat(8_388_608 - Buffer.byteLength(JSON.stringify(data)) - 1);
	const full = JSON.stringify(data);
	writeFileSync(path, full);
	let calls = 0;
	await assert.rejects(store.use(store.list().profiles[1], async () => {
		calls++;
		return fake("workspace-B", 2);
	}), /no room for renewal/);
	assert.ok(calls === 0 && text(path) === full);
});

test("a stale lock is not deleted by the extension during acquisition", async () => {
	const { store, dir, path, b } = await pair();
	const before = packed(dir);
	mkdirSync(`${path}.lock`);
	utimesSync(`${path}.lock`, new Date(0), new Date(0));
	await assert.rejects(store.use(b), /Cannot lock/);
	assert.ok(existsSync(`${path}.lock`) && packed(dir) === before);
});

test("a conflicting alias edit during rotation preserves the new backup without switching", async () => {
	const { store, path, b, labels, auth } = await pair();
	const key = parked(b.id);
	writeFileSync(path, JSON.stringify({ ...json(path), [key]: fake("workspace-B", 1, 0) }));
	const renewed = fake("workspace-B", 2);
	const result = await store.use(store.list().profiles[1], async () => {
		writeFileSync(labels, JSON.stringify({ ...json(labels), [b.id]: "new-work" }));
		return renewed;
	});
	assert.ok(!result.activated && json(path)[key].refresh === renewed.refresh);
	assert.ok(json(path)[PROVIDER].access === auth[PROVIDER].access);
	assert.equal(store.list().profiles[1].name, "new-work");
});

test("authorization expiring in the lock queue never replaces a valid login", async () => {
	const { dir, store, path, b, state } = await pair();
	const before = packed(dir);
	const release = await lockfile.lock(path);
	const pending = store.login(b, fake("workspace-B", 2, Date.now() + 50), state);
	await new Promise(resolve => setTimeout(resolve, 80));
	await release();
	await assert.rejects(pending, /expired/);
	assert.ok(before === packed(dir));
});

test("a fresh menu never grants unannounced network refresh after expiry", async () => {
	const { dir, store, b, state, path } = await pair();
	writeFileSync(path, JSON.stringify({ ...json(path), [parked(b.id)]: fake("workspace-B", 2, Date.now() + 200_000) }));
	const before = packed(dir);
	let calls = 0;
	await assert.rejects(store.use(b, async () => { calls++; return fake("workspace-B", 3); }, state), /Reopen \/gpt/);
	assert.ok(before === packed(dir) && calls === 0);
});

test("going offline while waiting for a switch lock prevents renewal at use", async () => {
	const { dir, store, path, b } = await pair();
	writeFileSync(path, JSON.stringify({ ...json(path), [parked(b.id)]: fake("workspace-B", 1, 0) }));
	const prior = process.env.PI_OFFLINE;
	const before = packed(dir);
	const release = await lockfile.lock(path);
	let calls = 0;
	try {
		const pending = store.use(store.list().profiles[1], async () => { calls++; return fake("workspace-B", 2); });
		process.env.PI_OFFLINE = " yes ";
		await release();
		await assert.rejects(pending, /offline/i);
		assert.equal(calls, 0);
		assert.ok(packed(dir) === before);
	} finally {
		if (prior === undefined) delete process.env.PI_OFFLINE; else process.env.PI_OFFLINE = prior;
	}
});

test("fallback aliases remain distinct after removing a different backup", async () => {
	const { store, labels, a, b } = await pair();
	await store.add("lab", fake("workspace-C"));
	const names = json(labels);
	delete names[a.id];
	names[b.id] = "account-1";
	writeFileSync(labels, JSON.stringify(names));
	const menu = store.list();
	await store.remove(menu.profiles.find(p => p.name === "lab")!, menu);
	assert.deepEqual(store.list().profiles.map(p => p.name), ["account-2", "account-1"]);
});

test("Windows refuses to replace a protected file even in a private directory", { skip: process.platform !== "win32" }, async () => {
	const { dir, path, store, b } = await pair();
	// Disable inheritance but retain all existing rules on this synthetic fixture only.
	execFileSync(join(process.env.SystemRoot!, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"), [
		"-NoLogo", "-NoProfile", "-NonInteractive", "-Command",
		"$ErrorActionPreference='Stop'; $acl=[IO.File]::GetAccessControl($env:FIXTURE_FILE); $acl.SetAccessRuleProtection($true,$true); [IO.File]::SetAccessControl($env:FIXTURE_FILE,$acl)",
	], { cwd: dir, stdio: "ignore", timeout: 5000, env: { SystemRoot: process.env.SystemRoot, FIXTURE_FILE: path } });
	const before = packed(dir);
	await assert.rejects(store.use(b), /Windows/);
	assert.ok(before === packed(dir));
});

test("two independent processes confirming different targets from the same menu cannot both win", async () => {
	const { dir, store, path } = await pair();
	await store.add("lab", fake("workspace-C"));
	const childCode = `
		import { accountStore, AccountError } from ${JSON.stringify(pathToFileURL(join(import.meta.dirname, "../src/accounts.ts")).href)};
		const store = accountStore(process.cwd());
		const menu = store.list();
		process.send("ready");
		process.once("message", async index => {
			try { await store.use(menu.profiles[index], undefined, menu); process.exitCode = 0; }
			catch (e) { process.exitCode = e instanceof AccountError && e.message.includes("changed") ? 2 : 3; }
			finally { process.disconnect(); }
		});`;
	const windows = [1, 2].map(index => {
		const child = spawn(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", childCode], {
			cwd: dir, timeout: 10_000, stdio: ["ignore", "ignore", "ignore", "ipc"],
			env: { PI_CODING_AGENT_DIR: dir, HOME: dir, USERPROFILE: dir, SystemRoot: process.env.SystemRoot },
		});
		const ready = new Promise<void>((resolve, reject) => {
			child.once("message", () => resolve());
			child.once("exit", () => reject(new Error("Window exited before the barrier")));
		});
		const done = new Promise(resolve => child.once("exit", resolve));
		return { ready, submit: () => child.send(index), done };
	});
	await Promise.all(windows.map(w => w.ready));
	windows.forEach(w => w.submit());
	assert.deepEqual((await Promise.all(windows.map(w => w.done))).sort(), [0, 2]);
	assert.equal(store.list().profiles.length, 3);
	assert.ok(["work", "lab"].includes(store.list().active!.name));
	assert.equal(new Set(Object.values(json(path)).map(v => (v as { access?: string }).access).filter(Boolean)).size, 3);
});
