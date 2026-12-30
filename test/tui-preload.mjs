// Pi 1.12.0 harness only. Install the barriers before importing any Pi code.
import assert from "node:assert/strict";
import child from "node:child_process";
import dgram from "node:dgram";
import dns from "node:dns";
import dnsPromises from "node:dns/promises";
import fs from "node:fs";
import http from "node:http";
import http2 from "node:http2";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import tls from "node:tls";
import { pathToFileURL } from "node:url";
import { fake } from "./fixtures.ts";
import { ACL_CHECK } from "../src/permissions.ts";

const env = process.env;
const project = process.cwd();
const root = dirname(project);
const home = join(root, "home"), agent = join(home, ".pi", "agent"), temp = join(root, "temp");
const eventFile = join(root, "events.jsonl");
const log = event => fs.appendFileSync(eventFile, `${JSON.stringify(event)}\n`);
const same = (a, b) => typeof a === "string" && resolve(a).toLowerCase() === resolve(b).toLowerCase();
let isolationCheck = 0;
const check = ok => { isolationCheck++; if (!ok) throw new Error(`TUI isolation check ${isolationCheck} failed`); };
check(process.platform === "win32" && basename(project) === "project" && /^\.pi-smoke-tui-[\w-]+$/.test(basename(root)));
check(same(root, env.GIT_CEILING_DIRECTORIES));
const dirs = {
  HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, XDG_CONFIG_HOME: home, XDG_CACHE_HOME: home,
  XDG_DATA_HOME: home, XDG_STATE_HOME: home, TEMP: temp, TMP: temp, TMPDIR: temp,
  PI_CODING_AGENT_DIR: agent, PI_CODING_AGENT_SESSION_DIR: join(root, "sessions"),
};
check(Object.entries(dirs).every(([key, value]) => same(env[key], value)) && same(homedir(), home) && same(tmpdir(), temp));
const keys = [...Object.keys(dirs), "SystemRoot", "WINDIR", "SystemDrive", "ComSpec", "PATH", "HOMEDRIVE", "HOMEPATH",
  "LOGONSERVER", "USERDOMAIN", "USERNAME", "NODE_V8_COVERAGE", "TERM", "COLORTERM", "PI_OFFLINE",
  "PI_SKIP_VERSION_CHECK", "PI_TUI_FIXTURE_SDK", "PI_TUI_FIXTURE_PROBE", "GIT_CEILING_DIRECTORIES"];
check(Object.keys(env).every(key => keys.some(allowed => allowed.toUpperCase() === key.toUpperCase())));
check(env.PI_OFFLINE === "1" && env.PI_SKIP_VERSION_CHECK === "1" && isAbsolute(env.PI_TUI_FIXTURE_SDK ?? ""));
const sdkFile = env.PI_TUI_FIXTURE_SDK;
const dist = basename(dirname(sdkFile)) === "bundle" ? dirname(dirname(sdkFile)) : dirname(sdkFile);
check(basename(sdkFile) === "index.js" && basename(dist) === "dist");
check(env.PI_TUI_FIXTURE_PROBE === "1" || (same(process.argv[1], join(dirname(sdkFile), "cli.js")) && process.argv.includes("--offline")));

let selfTest = true;
function blocked(kind) {
  if (!selfTest) log(kind);
  const error = new Error("Blocked by TUI fixture isolation");
  error.code = "EACCES";
  throw error;
}
const deny = (object, names, kind) => {
  for (const name of names) if (typeof object[name] === "function") object[name] = () => blocked(kind);
};

// Only the fixed, read-only ACL preflight may spawn, against this fixture alone.
const execFile = child.execFile;
const system = join(env.SystemRoot, "System32");
for (const name of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]) {
  child[name] = (file, args, options, callback) => {
    if (!selfTest && name === "execFile" && same(file, join(system, "WindowsPowerShell", "v1.0", "powershell.exe")) &&
        JSON.stringify(args) === JSON.stringify(["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", ACL_CHECK]) &&
        same(options?.env?.PI_ACCOUNT_DIRECTORY, agent) && same(options?.cwd, system) && !options.shell) {
      return execFile(file, args, options, callback);
    }
    const tool = typeof file === "string" && file.toLowerCase();
    const toolVersion = ["rg", "fd", "fdfind"].includes(tool) && args?.length === 1 && args[0] === "--version";
    const shellLookup = tool === "where" && args?.length === 1 && ["bash.exe", "git.exe", "pwsh.exe", "powershell.exe"].includes(args[0]);
    const gitBranch = tool === "git" && args?.join(" ") === "--no-optional-locks symbolic-ref --quiet --short HEAD";
    if (!selfTest && (toolVersion || shellLookup || gitBranch)) {
      const error = Object.assign(new Error("Local tool unavailable in TUI fixture"), { code: "ENOENT" });
      if (name.endsWith("Sync")) {
        if (name === "spawnSync") return { error, status: null, stdout: null, stderr: null };
        throw error;
      }
      throw error;
    }
    return blocked("process-blocked");
  };
}
deny(net, ["connect", "createConnection"], "network-blocked");
deny(net.Socket.prototype, ["connect"], "network-blocked");
deny(net.Server.prototype, ["listen"], "listen-blocked");
deny(tls, ["connect"], "network-blocked");
for (const mod of [http, https]) deny(mod, ["get", "request"], "network-blocked");
deny(http2, ["connect", "createServer", "createSecureServer"], "network-blocked");
deny(dgram, ["createSocket"], "network-blocked");
for (const mod of [dns, dnsPromises, dns.Resolver.prototype, dnsPromises.Resolver.prototype]) {
  deny(mod, [...new Set([...Object.getOwnPropertyNames(mod), ...Object.getOwnPropertyNames(Object.getPrototypeOf(mod))])]
    .filter(key => /^(?:lookup|resolve|reverse)/.test(key)), "network-blocked");
}
http.Server.prototype.listen = function (port, host) {
  if (!selfTest && port === 1455 && host === "127.0.0.1" && this.listenerCount("error") > 0) {
    log("callback-blocked");
    // The real OAuth implementation falls back to its native manual entry path.
    throw Object.assign(new Error("TUI fixture has no callback listener"), { code: "EADDRINUSE" });
  }
  return blocked("listen-blocked");
};
if (globalThis.WebSocket) globalThis.WebSocket = class { constructor() { blocked("network-blocked"); } };
const codes = new Map([["tui-add-fixture", 1], ["tui-renew-fixture", 2]]);
globalThis.fetch = async () => blocked("fetch-blocked");
const mockFetch = async (input, init) => {
  if (!selfTest && input === "https://chatgpt.com/backend-api/wham/usage" && !env.PI_OFFLINE) {
    const current = fake("workspace-A");
    const headers = new Headers(init.headers);
    if (headers.get("authorization") !== `Bearer ${current.access}` || headers.get("chatgpt-account-id") !== current.accountId ||
        init.redirect !== "error" || init.credentials !== "omit" || init.signal?.aborted) return blocked("fetch-blocked");
    log("usage");
    return Response.json({ rate_limit: {
      primary_window: { limit_window_seconds: 18000, used_percent: 92 },
      secondary_window: { limit_window_seconds: 604800, used_percent: 32 },
    } });
  }
  const body = init?.body;
  const rev = body instanceof URLSearchParams && codes.get(body.get("code"));
  if (selfTest || input !== "https://auth.openai.com/oauth/token" || init?.method !== "POST" || !rev ||
      body.get("grant_type") !== "authorization_code" || init.signal?.aborted) return blocked("fetch-blocked");
  log(`exchange-${rev}`);
  const fixture = fake("workspace-B", rev);
  return Response.json({ access_token: fixture.access, refresh_token: fixture.refresh, expires_in: 3600 });
};

// Pi's Windows startup otherwise removes the quarantine next to the installed package.
// No managed-install root is inherited. Refuse all rm* calls outside the test fixture.
const rmSync = fs.rmSync;
const isFixturePath = path => typeof path === "string" && resolve(path).toLowerCase().startsWith(root.toLowerCase() + sep);
const quarantine = join(dirname(dirname(dirname(dist))), ".pi-native-quarantine");
fs.rmSync = (path, ...args) => {
  if (typeof path === "string" && same(path, quarantine)) return;
  if (!isFixturePath(path)) return blocked("remove-blocked");
  return rmSync(path, ...args);
};
for (const mod of [fs, fs.promises]) {
  const rm = mod.rm;
  mod.rm = (path, ...args) => {
    if (!isFixturePath(path)) return blocked("remove-blocked");
    return rm(path, ...args);
  };
}
syncBuiltinESMExports();

// Zero real I/O: each probe must synchronously fail (fetch must reject) before loading Pi.
const denied = error => error?.code === "EACCES";
for (const probe of [() => child.spawn("not-a-command"), () => net.connect(1), () => new net.Socket().connect(1),
  () => tls.connect(1), () => http.request("http://127.0.0.1"), () => https.get("https://127.0.0.1"),
  () => http.createServer().listen(0), () => net.createServer().listen(0), () => dgram.createSocket("udp4"),
  () => dns.lookup("fixture.invalid")]) assert.throws(probe, denied);
await assert.rejects(fetch("https://fixture.invalid"), denied);
selfTest = false;
if (env.PI_TUI_FIXTURE_PROBE === "1") {
  log("preflight");
} else {
  // Pi captures the preexisting fetch at dispatcher-module load. Override it *after* that
  // import so configureHttpDispatcher recognizes and preserves this deliberate override.
  const sdk = await import(pathToFileURL(sdkFile).href);
  globalThis.fetch = mockFetch;
  check(sdk.VERSION === "1.12.0" && same(sdk.getAgentDir(), agent));
  const proto = sdk.LoginDialogComponent.prototype;
  check(typeof proto.showAuth === "function" && typeof proto.showDetails === "function");
  proto.showAuth = function () {
    // No authorization address, hyperlink, instructions about an actual browser or clipboard action.
    log("safe-dialog");
    this.showDetails(["Offline test · synthetic sign-in"]);
  };
  log("isolated");
}
