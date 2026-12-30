import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename } from "node:path";
import test, { type TestContext } from "node:test";
import { inspect, isDeepStrictEqual } from "node:util";
import { AccountError, accountStore, PROVIDER } from "../src/accounts.ts";
import { fake, fixture } from "./fixtures.ts";

const backupAlias = "backup";
const ioDetail = "synthetic-private-io-detail";
type Credential = ReturnType<typeof fake>;

// Keep even failed assertions and unexpected errors free of credential/identity data.
class TestFailure extends Error {}
function check(condition: unknown, message: string): asserts condition {
	if (!condition) throw new TestFailure(message);
}
function same(actual: unknown, expected: unknown, message: string) {
	check(isDeepStrictEqual(actual, expected), message);
}
function scenario(name: string, run: (t: TestContext) => Promise<void>) {
	test(name, async t => {
		try { await run(t); }
		catch (error) {
			if (error instanceof TestFailure) throw error;
			throw new TestFailure("Unexpected test error (original details withheld)");
		}
	});
}

function setup(signal?: AbortSignal) {
	const data = fixture();
	const store = accountStore(data.dir, signal);
	const [, labelsPath] = store.paths;
	const privateValues = [ioDetail, data.auth.openai.key];
	function track(credential: Credential) {
		privateValues.push(credential.access, credential.refresh);
		const payload = credential.access.split(".")[1];
		if (payload) privateValues.push(payload);
		if (typeof credential.accountId === "string") privateValues.push(credential.accountId, `member-${credential.accountId}`);
		return credential;
	}
	track(data.auth[PROVIDER]);
	function redacted(value: unknown) {
		const text = typeof value === "string" ? value : inspect(value, {
			showHidden: true, depth: null, maxStringLength: Infinity, maxArrayLength: Infinity, customInspect: false,
		});
		check(privateValues.every(secret => !text.includes(secret)), "Output exposed private data or raw I/O detail");
	}
	return { ...data, store, labelsPath, track, redacted };
}
type Setup = ReturnType<typeof setup>;

const readAuth = (s: Setup): Setup["auth"] & Record<string, unknown> => JSON.parse(fs.readFileSync(s.path, "utf8"));
const readLabels = (s: Setup) => fs.existsSync(s.labelsPath) ? fs.readFileSync(s.labelsPath) : undefined;
const snapshot = (s: Setup) => ({ auth: fs.readFileSync(s.path), labels: readLabels(s) });
function artifacts(s: Setup) {
	const names = fs.readdirSync(s.dir);
	check(names.includes(basename(s.path)) && names.every(name => name === basename(s.path) || name === basename(s.labelsPath)),
		"Authorization file missing or unexpected staging artifacts left behind");
	s.redacted(readLabels(s)?.toString("utf8"));
	s.redacted(s.store.list());
}

async function seeded(expired = false, signal?: AbortSignal) {
	const s = setup(signal);
	const backup = s.track(fake("workspace-B"));
	await s.store.add(backupAlias, backup);
	const auth = readAuth(s);
	const key = Object.keys(auth).find(k => k !== PROVIDER && isDeepStrictEqual(auth[k], backup));
	check(key !== undefined, "Setup did not persist the backup separately");
	if (expired) {
		auth[key] = s.track(fake("workspace-B", 1, 0));
		fs.writeFileSync(s.path, JSON.stringify(auth));
	}
	const target = s.store.list().profiles.find(p => p.name === backupAlias);
	check(target !== undefined && target.status === (expired ? "expired" : "fresh"), "Backup setup has the wrong state");
	return { ...s, key, auth, backup, target };
}

async function rejection(action: () => Promise<unknown>): Promise<unknown> {
	try { await action(); }
	catch (error) { return error; }
	throw new TestFailure("Operation unexpectedly succeeded");
}
function outcome(s: Setup, error: unknown, expected: RegExp) {
	s.redacted(error);
	check(error instanceof AccountError && expected.test(error.message), "Error did not report the expected commit state");
}

type Fault = { renameTo: string } | { writing: string };
// The runner isolates this file; patches only apply for one operation and are restored
// both on the default fs object and on the built-in's named ESM exports.
async function failIO(t: TestContext, s: Setup, fault: Fault, action: () => Promise<unknown>, expected: RegExp) {
	let triggered = false;
	const fail = () => {
		triggered = true;
		throw Object.assign(new Error(`${ioDetail}: ${s.auth[PROVIDER].refresh}`), { code: "ENOSPC" });
	};
	const { renameSync, writeFileSync } = fs;
	const patch = "renameTo" in fault
		? t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
			if (to === fault.renameTo) fail();
			renameSync(from, to);
		})
		: t.mock.method(fs, "writeFileSync", (file: fs.PathOrFileDescriptor, data: string | NodeJS.ArrayBufferView, options?: fs.WriteFileOptions) => {
			const text = typeof data === "string" ? data : Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("utf8");
			if (text.includes(fault.writing)) {
				// Simulate an ENOSPC after writing part of the synthetic payload.
				writeFileSync(file, text.slice(0, text.length >> 1), options);
				fail();
			}
			writeFileSync(file, data, options);
		});
	try {
		syncBuiltinESMExports();
		const error = await rejection(action);
		check(triggered, "Operation did not reach the injected I/O failure");
		outcome(s, error, expected);
	} finally {
		patch.mock.restore();
		syncBuiltinESMExports();
	}
}

scenario("add: failed authorization replacement retains the original login", async t => {
	const s = setup();
	const before = snapshot(s);
	const backup = s.track(fake("workspace-B"));
	await failIO(t, s, { renameTo: s.path }, () => s.store.add(backupAlias, backup), /Save failed.*authorization was not replaced/);
	same(fs.readFileSync(s.path), before.auth, "Failed add changed the authorization file");
	// An unused alias is allowed, but the backup must not appear as a saved account.
	const listed = s.store.list();
	check(listed.profiles.length === 1 && listed.active?.name === "main", "Failed add changed the visible account set");
	artifacts(s);
});

scenario("rename: failed alias replacement preserves the previous alias and authorization", async t => {
	const s = await seeded();
	const before = snapshot(s);
	await failIO(t, s, { renameTo: s.labelsPath }, () => s.store.rename(s.target, "renamed"), /Save failed/);
	same(snapshot(s), before, "Failed rename modified persisted state");
	artifacts(s);
});

scenario("switch: a partial write does not replace or discard either credential", async t => {
	const s = await seeded();
	const before = snapshot(s);
	await failIO(t, s, { writing: s.backup.refresh }, () => s.store.use(s.target), /Save failed.*authorization was not replaced/);
	same(snapshot(s), before, "Failed switch modified persisted state");
	artifacts(s);
});

scenario("remove: a failed alias cleanup reports that authorization removal already committed", async t => {
	const s = await seeded();
	const before = snapshot(s);
	await failIO(t, s, { renameTo: s.labelsPath }, () => s.store.remove(s.target), /removed.*alias.*not cleaned up/);
	const expected = { ...s.auth };
	delete expected[s.key];
	same(readAuth(s), expected, "Removal did not commit exactly the targeted backup deletion");
	same(readLabels(s), before.labels, "Failed cleanup changed persisted aliases");
	artifacts(s);
});

scenario("renewal: a write failure after refresh retains local state and reports the unsaved rotation", async t => {
	const s = await seeded(true);
	const before = snapshot(s);
	const renewed = s.track(fake("workspace-B", 2));
	let refreshes = 0;
	await failIO(t, s, { writing: renewed.refresh }, () => s.store.use(s.target, async () => {
		refreshes++;
		return renewed;
	}), /renewal.*could not be saved.*reauthorize/i);
	check(refreshes === 1, "Refresh did not complete exactly once");
	same(snapshot(s), before, "Unsaved rotation modified persisted state");
	artifacts(s);
});

scenario("renewal: an external write bypassing the lock wins over a pending switch", async () => {
	const s = await seeded(true);
	const before = snapshot(s);
	const external = s.track(fake("workspace-A", 2));
	const renewed = s.track(fake("workspace-B", 2));
	const text = JSON.stringify({ ...s.auth, [PROVIDER]: external });
	const externalText = Buffer.byteLength(text) === before.auth.length ? text + "\n" : text;
	let wrote = false;
	const error = await rejection(() => s.store.use(s.target, async () => {
		// The other writer intentionally does not call the store or acquire its lock.
		fs.writeFileSync(s.path, externalText);
		wrote = true;
		return renewed;
	}));
	check(wrote, "External writer did not run during refresh");
	outcome(s, error, /renewal.*could not be saved/i);
	same(fs.readFileSync(s.path, "utf8"), externalText, "Switch overwrote the external writer's state");
	same(readLabels(s), before.labels, "Rejected switch modified persisted aliases");
	artifacts(s);
});

scenario("shutdown: a completed renewal stays in backup without activating it", async () => {
	const controller = new AbortController();
	const s = await seeded(true, controller.signal);
	const before = snapshot(s);
	const renewed = s.track(fake("workspace-B", 2));
	let refreshes = 0;
	const result = await s.store.use(s.target, async (_credential, refreshSignal) => {
		refreshes++;
		controller.abort();
		refreshSignal?.throwIfAborted();
		return renewed;
	});
	check(refreshes === 1 && controller.signal.aborted, "Shutdown did not occur during the one in-flight refresh");
	s.redacted(result);
	check(result.activated === false, "Shutdown was reported as an activation");
	same(readAuth(s), { ...s.auth, [s.key]: renewed }, "Shutdown lost the renewed backup or changed other authorizations");
	same(readLabels(s), before.labels, "Shutdown modified persisted aliases");
	artifacts(s);
});
