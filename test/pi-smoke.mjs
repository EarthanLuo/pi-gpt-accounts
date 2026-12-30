// Real Pi SDK, native OAuth/request code, scripted UI and in-process fake HTTP only.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { Server, Socket } from "node:net";
import { dirname, join, resolve } from "node:path";
import lockfile from "proper-lockfile";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { accountStore, PROVIDER } from "../src/accounts.ts";
import { fake, fixture } from "./fixtures.ts";

assert.ok(process.argv[2], "Pass Pi 1.12.0 dist/index.js [path to pi-gpt-quota]");
const sdkPath = resolve(process.argv[2]);
const forecastPath = process.argv[3] && resolve(process.argv[3]);
const root = resolve(import.meta.dirname, "..");
const { dir, auth, path } = fixture();
for (const key of Object.keys(process.env)) {
	if (!/^(PATH|SystemRoot|WINDIR|COMSPEC)$/i.test(key)) delete process.env[key];
}
for (const key of ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "XDG_CONFIG_HOME", "PI_CODING_AGENT_DIR", "TEMP", "TMP", "TMPDIR"]) {
	process.env[key] = dir;
}
process.chdir(dir);
const packages = forecastPath ? [forecastPath, root] : [root];
writeFileSync(join(dir, "settings.json"), JSON.stringify({ packages, defaultProvider: PROVIDER, transport: "sse" }));
const read = () => readFileSync(path, "utf8");
const snapshot = () => [read(), readFileSync(join(dir, "gpt-accounts.json"), "utf8")].join("\n");
const store = accountStore(dir);
const a = auth[PROVIDER];
let b = fake("workspace-B");
const sent = [], usage = [], events = [], messages = [], screens = [], errors = [];
let forecasts = 0, exchanges = 0, refreshes = 0, unexpected = 0;
let holdRequest, holdQuota, rotate, loginFailure = false, rejectUsage = false;
const blocked = () => { unexpected++; throw new Error("Unexpected I/O"); };
Socket.prototype.connect = blocked;
Server.prototype.listen = function (port) {
	if (port !== 1455) blocked();
	throw new Error("No callback port in this fixture"); // Pi falls back to manual input.
};
globalThis.WebSocket = class { constructor() { blocked(); } };
globalThis.fetch = async (url, init) => {
	if (String(url) === "https://auth.openai.com/oauth/token") {
		if (init.body.get("grant_type") === "refresh_token") {
			refreshes++;
			if (!rotate || init.body.get("refresh_token") !== rotate.before.refresh) blocked();
			await rotate.release.promise;
			const value = rotate.after;
			return Response.json({ access_token: value.access, refresh_token: value.refresh, expires_in: 3600 });
		}
		if (init.body.get("code") !== "fixture-code") blocked();
		exchanges++;
		if (loginFailure) return new Response("sensitive-diagnostic", { status: 400 });
		return Response.json({ access_token: b.access, refresh_token: b.refresh, expires_in: 3600 });
	}
	const headers = new Headers(init.headers);
	const id = headers.get("chatgpt-account-id");
	if (String(url) === "https://codex-reset.com/api/forecast" && forecastPath) {
		if (id || headers.has("authorization") || headers.has("cookie") || init.credentials !== "omit") blocked();
		forecasts++;
		return Response.json({ probabilities: { rounded_24h: 42 } });
	}
	if (String(url) === "https://chatgpt.com/backend-api/wham/usage") {
		const current = JSON.parse(read())[PROVIDER];
		if (!current || current.accountId !== id || headers.get("authorization") !== `Bearer ${current.access}` ||
			init.credentials !== "omit" || init.redirect !== "error") blocked();
		usage.push(id);
		if (rejectUsage) return new Response("sensitive-diagnostic", { status: 401 });
		if (holdQuota && usage.length === 1) { holdQuota.signal = init.signal; await holdQuota.promise; }
		return Response.json({ rate_limit: { primary_window: { limit_window_seconds: 604800, used_percent: id === b.accountId ? 30 : 80 } } });
	}
	const credential = [a, b, rotate?.after].find(c => c?.accountId === id && headers.get("authorization") === `Bearer ${c.access}`);
	if (!credential || String(url) !== "https://chatgpt.com/backend-api/codex/responses") blocked();
	sent.push(id);
	if (holdRequest && sent.length === 1) await holdRequest.promise;
	return new Response('data: {"type":"response.completed","response":{"id":"resp_fixture","status":"completed","output":[]}}\n\n',
		{ headers: { "content-type": "text/event-stream" } });
};
const sdk = await import(pathToFileURL(sdkPath).href);
assert.equal(sdk.VERSION, "1.12.0");
assert.ok(sdk.getAgentDir() === dir);
sdk.initTheme("dark", false);
// Suppress the browser before creating a runtime, even for synchronous auth callbacks.
sdk.LoginDialogComponent.prototype.showAuth = function () { this.showDetails(["Simulated sign-in"]); };
async function isolatedLoader() {
	const loader = new sdk.DefaultResourceLoader({ cwd: dir, agentDir: dir, noContextFiles: true, noSkills: true, noPromptTemplates: true,
		extensionFactories: [pi => { pi.events.on("pi-gpt-accounts:changed", value => events.push(value)); }] });
	await loader.reload();
	return loader;
}
const resourceLoader = await isolatedLoader();
const modelRuntime = await sdk.ModelRuntime.create({ allowModelNetwork: false });
const model = modelRuntime.getModels(PROVIDER)[0];
const manager = sdk.SessionManager.inMemory(dir);
const { session } = await sdk.createAgentSession({
	cwd: dir, agentDir: dir, resourceLoader, modelRuntime, model, noTools: true, sessionManager: manager,
});
const other = await sdk.ModelRuntime.create({ allowModelNetwork: false });
const theme = { fg: (_color, text) => text, bold: text => text };
const widgets = new Map();
const personal = () => widgets.get("pi-gpt-accounts:quota")?.render(120)[0] ?? "";
const community = () => widgets.get("pi-gpt-quota")?.render(120)[0] ?? "";
let status, steps = [], cancelLogin = false, cancelSave = false, holdLogin, quotaScreen;
let prompts = 0;
const ui = {
	setWidget(key, make, options) {
		if (!make) { widgets.delete(key); return; }
		assert.equal(options.placement, "belowEditor");
		widgets.set(key, make({ requestRender() {} }, theme));
	},
	setStatus(key, value) { if (key === "pi-gpt-accounts") status = value; },
	notify(text) { messages.push(text); },
	async select(title, items) {
		prompts++;
		screens.push(title, ...items);
		const next = steps.shift();
		if (next === null) return undefined;
		const match = items.find(item => item.includes(next));
		if (!match) { errors.push("Unexpected menu"); return undefined; }
		return match;
	},
	async input() { return steps.shift() ?? undefined; },
	async custom(factory, options) {
		if (options?.blocked?.message === "Personal quota") {
			return new Promise(done => {
				const keys = { getKeys: id => [id.split(".").at(-1)], matches: (data, id) => id === `tui.select.${data}` };
				quotaScreen = factory({ requestRender() {}, terminal: { rows: 40 } }, theme, keys, () => {
					quotaScreen.dispose(); quotaScreen = undefined; done();
				});
			});
		}
		return new Promise(done => {
			const dialog = factory({ requestRender() {} }, theme, { getKeys: () => [], matches: key => key === "\x1b" }, done);
			if (!(dialog instanceof sdk.LoginDialogComponent)) {
				if (cancelSave) setTimeout(() => dialog.handleInput("\x1b"), 40);
				return;
			}
			dialog.showManualInput = async () => {
				screens.push(...dialog.render(32));
				if (holdLogin) { holdLogin.entered.resolve(); return holdLogin.input.promise; }
				if (cancelLogin) { dialog.handleInput("\x1b"); throw new Error("cancel"); }
				return "fixture-code";
			};
		});
	},
};
async function run(...choices) {
	steps = choices;
	await session.prompt("/gpt");
	assert.equal(steps.length, 0, "Menu exited early");
	assert.equal(errors.length, 0, "Unexpected menu or runtime error");
}
const select = name => run(`Backup · ${name}`, "Switch to this account", "Confirm switch");
async function send(runtime) {
	const response = await runtime.completeSimple(model, { messages: [{ role: "user", content: "synthetic prompt", timestamp: Date.now() }] },
		{ transport: "sse", maxRetries: 0, sessionId: "fixture" });
	assert.equal(response.stopReason, "stop");
}
async function until(check, label) {
	for (let i = 0; i < 150; i++) { if (check()) return; await sleep(25); }
	assert.fail(`Timed out: ${label}`);
}
const bindings = { mode: "tui", uiContext: ui, onError: () => errors.push("host error") };
const leak = /fixture|workspace-|member-|dummy|sensitive-diagnostic|auth\.openai|eyJ|[a-f0-9]{24}/;
const quit = () => session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
try {
	holdQuota = Promise.withResolvers();
	await session.bindExtensions(bindings);
	assert.ok(session.extensionRunner.getCommand("gpt"));
	assert.ok(!session.getAllTools().some(t => /gpt|account/.test(t.name)));
	assert.equal(status, "GPT: main");
	await until(() => usage.length === 1, "initial quota");
	assert.equal(widgets.size, packages.length);
	assert.equal(!!session.extensionRunner.getCommand("quota"), !!forecastPath);
	assert.equal(forecasts, forecastPath ? 1 : 0);
	if (forecastPath) await until(() => community().includes("42%"), "independent forecast during held usage");
	assert.match(personal(), /Loading/);
	const before = read();
	steps = [null];
	await session.prompt("/gpt add ignored");
	assert.equal(steps.length, 0);
	assert.ok(screens[0].includes("Arguments ignored"));
	assert.ok(before === read() && exchanges === 0);
	await run("Add account", "work");
	assert.equal(exchanges, 1);
	assert.equal(status, "GPT: main");
	const both = snapshot();
	cancelLogin = true;
	await run("Add account", "cancelled", null, null);
	await run("Backup · work", "Reauthorize", null, null);
	assert.equal(exchanges, 1);
	cancelLogin = false;
	loginFailure = true;
	await run("Backup · work", "Reauthorize");
	assert.match(messages.at(-1), /sign-in failed/i);
	loginFailure = false;
	await run("Backup · work", "Remove backup account", null, "Rename", null, "Switch to this account", "Back", null, null);
	const release = await lockfile.lock(path);
	cancelSave = true;
	try { await select("work"); } finally { cancelSave = false; await release(); }
	assert.match(messages.at(-1), /Stopped waiting/);
	assert.ok(snapshot() === both);
	assert.equal(events.length, 0);
	b = fake("workspace-B", 2);
	await run("Backup · work", "Reauthorize");
	assert.ok(JSON.parse(read())[`pi-gpt-accounts:${store.list().profiles[1].id}`].access === b.access);
	await run("Backup · work", "Rename", "team");
	assert.equal(events.length, 0);

	// Keep one request in flight across the switch. The two later resolutions must use B.
	holdRequest = Promise.withResolvers();
	const pending = send(other);
	await until(() => sent.length === 1, "first dispatched request");
	await select("team");
	assert.equal(status, "GPT: team");
	await Promise.all([send(modelRuntime), send(other)]);
	holdRequest.resolve();
	await pending;
	assert.equal(holdQuota.signal.aborted, true);
	await until(() => personal().includes("week left 70%"), "new quota");
	holdQuota.resolve();
	await sleep(40);
	assert.match(personal(), /week left 70%/);
	assert.doesNotMatch(personal(), /forecast|42%/i);
	await select("main");
	await send(other);
	assert.ok(sent.join() === [a.accountId, b.accountId, b.accountId, a.accountId].join());
	assert.equal(session.model.id, model.id);
	await until(() => personal().includes("week left 20%"), "restored quota");
	assert.equal(events.length, 2);
	const opened = run("Personal quota", null);
	await until(() => !!quotaScreen, "quota details");
	const details = () => quotaScreen.render(80).join("\n");
	assert.match(details(), /week quota · 20% left/);
	assert.doesNotMatch(details(), /forecast|42%/i);
	assert.equal(usage.length, 3);

	// Another process uses the shared file. Request resolution does not wait for the footer poll.
	execFileSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", `
		import { accountStore } from ${JSON.stringify(pathToFileURL(join(root, "src/accounts.ts")).href)};
		const store = accountStore(process.env.PI_CODING_AGENT_DIR);
		await store.use(store.list().profiles[1]);`], { cwd: dir, stdio: "ignore" });
	await send(modelRuntime);
	assert.ok(sent.at(-1) === b.accountId);
	await until(() => status === "GPT: team", "external switch");
	assert.equal(events.length, 3);
	assert.doesNotMatch(personal() + details(), /20%/);
	await until(() => details().includes("70% left"), "external quota in live details");
	assert.ok(usage.join() === [a.accountId, b.accountId, a.accountId, b.accountId].join());
	assert.equal(forecasts, forecastPath ? 1 : 0);
	if (forecastPath) assert.match(community(), /42%/);
	quotaScreen.handleInput("confirm");
	assert.match(details(), /cooling down/);
	quotaScreen.handleInput("cancel");
	await opened;
	assert.equal(usage.length, 4);
	// Pi's own request refresh holds the same file lock. A switch parks the new token.
	rotate = { before: b, after: fake("workspace-B", 3), release: Promise.withResolvers() };
	writeFileSync(path, JSON.stringify({ ...JSON.parse(read()), [PROVIDER]: { ...b, expires: 0 } }));
	const refreshing = send(other);
	await until(() => refreshes === 1, "native refresh");
	const switching = select("main");
	await sleep(80);
	assert.equal(status, "GPT: team");
	rotate.release.resolve();
	await Promise.all([refreshing, switching]);
	assert.equal(status, "GPT: main");
	assert.ok(JSON.parse(read())[`pi-gpt-accounts:${store.list().profiles[1].id}`].access === rotate.after.access);
	assert.equal(refreshes, 1);
	await send(other);
	assert.ok(sent.at(-1) === a.accountId);
	assert.equal(events.length, 4);
	const stable = snapshot();
	assert.equal(manager.getEntries().filter(e => ["custom", "custom_message", "message"].includes(e.type)).length, 0);
	const first = manager.appendMessage({ role: "user", content: "branch one", timestamp: Date.now() });
	manager.appendMessage({ role: "user", content: "branch two", timestamp: Date.now() });
	const leaf = manager.getLeafId();
	await session.navigateTree(first, { summarize: false });
	assert.notEqual(manager.getLeafId(), leaf);
	// A late answer from the old UI cannot commit or start another exchange.
	holdLogin = { entered: Promise.withResolvers(), input: Promise.withResolvers() };
	const priorExchanges = exchanges;
	const interrupted = run("Backup · team", "Reauthorize");
	await holdLogin.entered.promise;
	const beforeReload = usage.length;
	await session.reload();
	holdLogin.input.resolve("fixture-code");
	await interrupted;
	holdLogin = undefined;
	assert.equal(exchanges, priorExchanges);
	assert.equal(session.extensionRunner.getRegisteredCommands().filter(c => c.name === "gpt").length, 1);
	assert.equal(status, "GPT: main");
	assert.ok(snapshot() === stable && events.length === 4);
	await until(() => personal().includes("week left 20%"), "quota after reload");
	assert.equal(usage.length, beforeReload + 1);
	assert.equal(widgets.size, packages.length);
	assert.equal(forecasts, forecastPath ? 2 : 0);
	rejectUsage = true;
	await select("team");
	await until(() => personal().includes("Login required"), "usage login pause");
	rejectUsage = false;
	const priorUsage = usage.length;
	b = fake("workspace-B", 4);
	await run("Current · team", "Reauthorize");
	await until(() => personal().includes("week left 70%"), "usage resumed after same-account login");
	assert.equal(usage.length, priorUsage + 1);
	assert.equal(events.length, 5);
	if (forecastPath) assert.equal(forecasts, 2);
	await run("Backup · main", "Remove backup account", "Confirm removal");
	assert.equal(store.list().profiles.length, 1);
	assert.equal(events.length, 5);
	if (!forecastPath) {
		// An unreadable local catalog must hide the balance without inventing a logout.
		const labels = join(dir, "gpt-accounts.json");
		const aliases = readFileSync(labels);
		writeFileSync(labels, "{");
		await until(() => status === "GPT: status unknown", "unreadable catalog");
		assert.doesNotMatch(personal(), /%/);
		writeFileSync(labels, aliases);
		await until(() => personal().includes("week left 70%"), "restored quota after catalog recovery");
		assert.equal(events.length, 5);
		// External native logout/login and same-workspace member changes must invalidate exactly once.
		const saved = read();
		writeFileSync(path, JSON.stringify({ openai: auth.openai }));
		await until(() => status === "GPT: signed out" && !modelRuntime.getProviderAuthStatus(PROVIDER).configured, "native logout");
		assert.doesNotMatch(personal(), /%/);
		writeFileSync(path, saved);
		await until(() => status === "GPT: team" && modelRuntime.getProviderAuthStatus(PROVIDER).configured, "native login");
		writeFileSync(path, JSON.stringify({ ...JSON.parse(saved), [PROVIDER]: fake("workspace-B", 5, undefined, "different") }));
		await until(() => events.length === 8, "same-workspace member change");
		writeFileSync(path, saved);
		await until(() => events.length === 9, "restored member");
	}
	assert.ok(events.every(value => value === undefined));
	assert.ok(!leak.test(JSON.stringify([messages, screens, manager.getEntries(), events])));
	assert.equal(unexpected, 0);
	const closing = run("Personal quota");
	await until(() => !!quotaScreen, "open quota during shutdown");
	await quit();
	await closing;
	assert.equal(quotaScreen, undefined);
	assert.equal(status, undefined);
	assert.equal(widgets.size, 0);
	if (!forecastPath) {
		const stable = snapshot();
		const transcript = join(dir, "resume.jsonl");
		const timestamp = new Date().toISOString();
		writeFileSync(transcript, [
			{ type: "session", version: 3, id: "synthetic", cwd: dir, timestamp },
			{ type: "message", id: "aaaabbbb", parentId: null, timestamp, message: { role: "user", content: "/gpt remove team", timestamp: Date.now() } },
		].map(entry => JSON.stringify(entry)).join("\n") + "\n");
		const { ReadOnlyAuthStorage } = await import(pathToFileURL(join(dirname(sdkPath), "core/auth-storage.js")).href);
		const readOnly = await sdk.ModelRuntime.create({ credentials: new ReadOnlyAuthStorage(path), allowModelNetwork: false });
		for (const mode of ["resume", "readonly", "rpc", "child"]) {
			const priorPrompts = prompts, priorUsage = usage.length;
			if (mode === "child") process.env.PI_SUBAGENT_CHILD = "1";
			const { session: resumed } = await sdk.createAgentSession({
				cwd: dir, agentDir: dir, modelRuntime: mode === "readonly" ? readOnly : other, model, noTools: true,
				sessionManager: sdk.SessionManager.open(transcript), sessionStartEvent: { reason: "resume", type: "session_start" },
				resourceLoader: await isolatedLoader(),
			});
			await resumed.bindExtensions({ ...bindings, mode: mode === "rpc" ? "rpc" : "tui" });
			assert.equal(!!resumed.extensionRunner.getCommand("gpt"), mode !== "child");
			if (mode === "readonly" || mode === "rpc") await resumed.prompt("/gpt");
			if (mode === "readonly") assert.match(messages.at(-1), /authorization store/);
			if (mode === "resume") assert.equal(status, "GPT: team");
			else { await sleep(20); assert.equal(usage.length, priorUsage); }
			assert.equal(prompts, priorPrompts);
			await resumed.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
			resumed.dispose();
			delete process.env.PI_SUBAGENT_CHILD;
		}
		await readOnly.dispose();
		assert.ok(stable === snapshot() && !leak.test(readFileSync(transcript, "utf8")));
		assert.equal(status, undefined);
		assert.equal(exchanges, priorExchanges + 1);
		assert.equal(events.length, 9);

		// Two independent Pi command runtimes confirm different targets from one shared snapshot.
		await store.add("left", fake("workspace-C"));
		await store.add("right", fake("workspace-D"));
		const windows = [], footers = [], results = [];
		const barrier = Promise.withResolvers();
		let confirmations = 0;
		for (const [i, name] of ["left", "right"].entries()) {
			const { session: window } = await sdk.createAgentSession({ cwd: dir, agentDir: dir, modelRuntime: i ? other : modelRuntime,
				model, noTools: true, sessionManager: sdk.SessionManager.inMemory(dir), resourceLoader: await isolatedLoader() });
			const choices = [`Backup · ${name}`, "Switch to this account", "Confirm switch"];
			await window.bindExtensions({ ...bindings, uiContext: { ...ui,
				setStatus(key, value) { if (key === "pi-gpt-accounts") footers[i] = value; },
				notify(message) { results.push(message); },
				async select(_title, items) {
					const next = choices.shift();
					if (next === "Confirm switch") {
						if (++confirmations === 2) barrier.resolve();
						await barrier.promise;
					}
					return items.find(item => item.includes(next));
				},
			} });
			windows.push(window);
		}
		const simultaneous = Promise.all(windows.map(window => window.prompt("/gpt")));
		await until(() => confirmations === 2, "competing Pi windows");
		await simultaneous;
		assert.equal(results.filter(msg => msg.includes("Switched to")).length, 1);
		assert.equal(results.filter(msg => msg.includes("changed")).length, 1);
		const winner = store.list().active.name;
		assert.ok(["left", "right"].includes(winner) && store.list().profiles.length === 3);
		await until(() => footers.length === 2 && footers.every(value => value === `GPT: ${winner}`), "both footers converge");
		assert.ok(events.length === 11 && events.every(value => value === undefined));
		assert.ok(!leak.test(JSON.stringify(results)));
		for (const window of windows) {
			await window.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
			window.dispose();
		}
		assert.ok(footers.every(value => value === undefined));

		// A native renewal initiated by the startup poll belongs to Pi. Shutdown
		// must not drop a rotated credential or let the retired job dispatch usage.
		const expired = JSON.parse(read());
		expired[PROVIDER].expires = 0;
		writeFileSync(path, JSON.stringify(expired));
		rotate = { before: expired[PROVIDER], after: fake(expired[PROVIDER].accountId, 8), release: Promise.withResolvers() };
		const count = usage.length;
		const { session: renewing } = await sdk.createAgentSession({ cwd: dir, agentDir: dir, modelRuntime, model,
			noTools: true, sessionManager: sdk.SessionManager.inMemory(dir), resourceLoader: await isolatedLoader() });
		await renewing.bindExtensions(bindings);
		await until(() => refreshes === 2, "startup usage renewal");
		await renewing.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		rotate.release.resolve();
		await until(() => JSON.parse(read())[PROVIDER].access === rotate.after.access, "native renewal persisted");
		await sleep(50);
		assert.equal(usage.length, count);
		assert.equal(widgets.size, 0);
		assert.equal(events.length, 11);
		renewing.dispose();
	}
	assert.equal(unexpected + errors.length, 0);
	console.log(`Pi ${sdk.VERSION} SDK (${forecastPath ? "with forecast" : "standalone"}): ${sent.length} model, ${usage.length} personal, ${forecasts} community mock requests, ${events.length} empty invalidations, ${refreshes} native refresh, reload and shutdown OK.`);
} finally {
	holdRequest?.resolve(); holdQuota?.resolve(); rotate?.release.resolve();
	session.dispose();
	await Promise.all([modelRuntime.dispose(), other.dispose()]);
}
