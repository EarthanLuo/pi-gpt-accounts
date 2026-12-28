// Run with Node's type stripping and an installed Pi SDK entry point. All accounts and network responses are fixtures.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { fixture, fake } from "./fixtures.ts";

const sdkPath = process.argv[2];
const quotaPath = process.argv[3];
assert.ok(sdkPath, "Pass the path of pi-coding-agent/dist/index.js");
const { dir, auth } = fixture();
process.env.PI_CODING_AGENT_DIR = dir;
delete process.env.PI_OFFLINE;
const provider = "openai-codex";
const packages = [resolve(import.meta.dirname, "..")];
if (quotaPath) packages.unshift(resolve(quotaPath));
writeFileSync(join(dir, "settings.json"), JSON.stringify({ packages, defaultProvider: provider, transport: "sse" }));
const b = fake("workspace-B");
const usage = [];
const sent = [];
let forecasts = 0;
let exchanges = 0;
globalThis.fetch = async (url, init) => {
	if (String(url) === "https://auth.openai.com/oauth/token") {
		assert.equal(init.body.get("code"), "fixture-code");
		exchanges++;
		return Response.json({ access_token: b.access, refresh_token: b.refresh, expires_in: 3600 });
	}
	if (String(url) === "https://codex-reset.com/api/forecast") {
		forecasts++;
		return Response.json({ probabilities: { rounded_24h: 20 } });
	}
	const headers = new Headers(init.headers);
	const id = headers.get("chatgpt-account-id");
	const credential = id === "workspace-B" ? b : auth[provider];
	assert.equal(headers.get("authorization"), `Bearer ${credential.access}`);
	if (String(url).endsWith("/wham/usage")) {
		usage.push(id);
		return Response.json({ rate_limit: { primary_window: { limit_window_seconds: 604800, used_percent: id === "workspace-B" ? 30 : 80 } } });
	}
	assert.equal(String(url), "https://chatgpt.com/backend-api/codex/responses");
	sent.push(id);
	return new Response('data: {"type":"response.completed","response":{"id":"resp_fixture","status":"completed","output":[]}}\n\n',
		{ headers: { "content-type": "text/event-stream" } });
};

const sdk = await import(pathToFileURL(resolve(sdkPath)).href);
assert.equal(sdk.getAgentDir(), dir);
sdk.initTheme("dark", false);
const modelRuntime = await sdk.ModelRuntime.create({ allowModelNetwork: false });
const model = modelRuntime.getModels(provider)[0];
const { session } = await sdk.createAgentSession({
	cwd: dir, agentDir: dir, modelRuntime, model, noTools: true, sessionManager: sdk.SessionManager.inMemory(dir),
});
const other = await sdk.ModelRuntime.create({ allowModelNetwork: false });
const messages = [];
let status;
let choice;
let cancelLogin = false;
let widget;
const ui = {
	setWidget(_key, make) {
		widget = make?.({ requestRender() {} }, { fg: (_color, text) => text, bold: text => text });
	},
	setStatus(key, value) { if (key === "pi-gpt-accounts") status = value; },
	notify(text) { messages.push(text); },
	async select(_title, items) { assert.ok(items.includes(choice)); return choice; },
	async confirm() { return false; },
	async custom(factory) {
		return new Promise((done, reject) => {
			const dialog = factory({ requestRender() {} }, {}, {}, done);
			// Replace the browser action before the asynchronous OAuth flow reaches it.
			dialog.showAuth = () => {};
			dialog.showManualInput = async () => {
				if (cancelLogin) { dialog.handleInput("\x1b"); throw new Error("cancel"); }
				return "fixture-code";
			};
			if (!dialog.signal) reject(new Error("Missing native dialog"));
		});
	},
};
async function send(runtime) {
	const result = await runtime.completeSimple(model, { messages: [{ role: "user", content: "fixture", timestamp: Date.now() }] },
		{ transport: "sse", maxRetries: 0, sessionId: "fixture" });
	assert.equal(result.stopReason, "stop", result.errorMessage);
}
try {
	await session.bindExtensions({ mode: "tui", uiContext: ui, onError: e => messages.push(e.error) });
	assert.ok(session.extensionRunner.getCommand("gpt"), "Extension was not loaded");
	assert.equal(status, "GPT: main", messages.join("\n"));
	await send(other);
	await session.prompt("/gpt add work");
	assert.equal(exchanges, 1, messages.join("\n"));
	assert.equal(status, "GPT: main");
	cancelLogin = true;
	await session.prompt("/gpt add cancelled");
	assert.equal(exchanges, 1);
	await session.prompt("/gpt remove work"); // Cancelled confirmation.
	choice = "work";
	await session.prompt("/gpt");
	assert.equal(status, "GPT: work", messages.join("\n"));
	await send(modelRuntime);
	await send(other);
	if (quotaPath) assert.match(widget.render(120)[0], /周剩余 70%/);
	await session.prompt("/gpt main");
	assert.equal(status, "GPT: main", messages.join("\n"));
	await send(other);
	assert.deepEqual(sent, ["workspace-A", "workspace-B", "workspace-B", "workspace-A"]);
	assert.equal(session.model.id, model.id);
	assert.doesNotMatch(messages.join("\n"), /fixture|workspace-|dummy/);
	if (quotaPath) {
		assert.match(widget.render(120)[0], /周剩余 20%/);
		assert.deepEqual(usage, ["workspace-A", "workspace-B", "workspace-A"]);
		assert.equal(forecasts, 1);
	}
	// A different Pi process changes the shared store. Neither runtime is restarted.
	execFileSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", `
		import { accountStore } from "./src/accounts.ts";
		const store = accountStore(process.env.PI_CODING_AGENT_DIR);
		await store.use(store.list().profiles.find(p => p.name === "work"));
	`], { cwd: packages.at(-1) });
	await send(modelRuntime);
	assert.equal(sent.at(-1), "workspace-B");
	for (let i = 0; i < 40 && status !== "GPT: work"; i++) await sleep(50);
	assert.equal(status, "GPT: work");
	if (quotaPath) {
		assert.deepEqual(usage, ["workspace-A", "workspace-B", "workspace-A", "workspace-B"]);
		assert.equal(forecasts, 1);
	}
	console.log({ pi: sdk.VERSION, status, messages, sent, usage, forecasts, exchanges });
	await session.reload();
	assert.equal(status, "GPT: work");
	assert.equal(session.extensionRunner.getRegisteredCommands().filter(c => c.name === "gpt").length, 1);
	await session.prompt("/gpt main");
	assert.equal(status, "GPT: main");
	console.log("Reload OK: one /gpt, switched back to main.");
} finally {
	await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
	session.dispose();
	await Promise.all([modelRuntime.dispose(), other.dispose()]);
}
