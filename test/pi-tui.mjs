// Windows, Node >=22.19, Pi 1.12.0 (bundled or unbundled CLI). No installs or network.
// node test/pi-tui.mjs <absolute path to pi-coding-agent/dist/cli.js> [--capture]
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { release, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, parse } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { capture, viewport } from "./capture.mjs";
import { fake } from "./fixtures.ts";

const testDir = import.meta.dirname;
const repo = dirname(testDir);
const provider = "openai-codex";
const enter = "\r", esc = "\x1b", down = "\x1b[B", up = "\x1b[A";
const rootTitle = /^GPT accounts · all windows in the same Pi directory$/u;
const rootPrefix = /^GPT accounts ·/u;
const ignoredNotice = "Arguments ignored. Choose from the menu.";
const wide = { cols: 80, rows: 30 };
const add = "+ Add account", use = "Switch to this account", rename = "Rename", login = "Reauthorize", remove = "Remove backup account";
const back = "Back", confirmSwitch = "Confirm switch", confirmRemoval = "Confirm removal";
const selectorHint = /↑↓[^\n]*navigate[^\n]*select[^\n]*cancel/i;
const inputHint = /\bsubmit\b.*\bcancel\b/i;
const authTitle = /^Sign in to ChatGPT · (?:discarded|work|office)$/u;
const authHint = "You can also paste the callback";
const captureMode = process.argv[3] === "--capture";
const parked = id => `pi-gpt-accounts:${hash(id)}`;
const hash = id => createHash("sha256").update(id).digest("hex").slice(0, 24);
const a = fake("workspace-A"), b = fake("workspace-B"), renewed = fake("workspace-B", 2);
const unrelated = { type: "api_key", key: "unrelated-fixture" };
const fixtureEvents = new Set(["preflight", "isolated", "startup", "unlock", "safe-dialog", "callback-blocked", "exchange-1",
  "exchange-2", "lock", "shutdown-reload", "reload", "usage", "advanced", "shutdown-quit"]);
let step = "arguments or local dependencies";
let close = () => {};
let failure = ""; // Only fixed labels belong in public diagnostics.
const need = (ok, label) => { if (!ok) { failure = label; throw new Error("TUI acceptance assertion failed"); } };
function stop(code) {
  try { close(); } catch { code = 1; }
  // Some node-pty builds retain their ConPTY worker even after a confirmed clean child exit.
  process.exit(code);
}
function reportFailure(label = failure) {
  // No exception objects/stacks, argv, PTY output, URLs, paths, fixture contents or credentials.
  writeFileSync(2, `Pi TUI acceptance failed: ${step}${label ? `: ${label}` : ""}.\n`);
}
for (const event of ["uncaughtException", "unhandledRejection"]) {
  process.once(event, () => {
    try { reportFailure("test runner had an async error"); } finally { stop(1); }
  });
}

function setup(cli, systemRoot) {
  const root = mkdtempSync(join(tmpdir(), ".pi-smoke-tui-"));
  const home = join(root, "home"), agent = join(home, ".pi", "agent"), project = join(root, "project");
  const temp = join(root, "temp"), sessions = join(root, "sessions");
  for (const dir of [agent, project, temp, sessions]) mkdirSync(dir, { recursive: true });
  const auth = join(agent, "auth.json"), labels = join(agent, "gpt-accounts.json"), events = join(root, "events.jsonl");
  const sdkPath = join(dirname(cli), "index.js");
  const fixture = join(root, "session-fixture.mjs");
  const env = {
    SystemRoot: systemRoot, WINDIR: systemRoot, SystemDrive: parse(systemRoot).root.slice(0, 2),
    ComSpec: join(systemRoot, "System32", "cmd.exe"), PATH: [dirname(process.execPath), join(systemRoot, "System32"), systemRoot].join(";"),
    // libuv fills in missing Windows environment keys from its parent. Supply synthetic ones explicitly.
    HOMEDRIVE: parse(home).root.slice(0, 2), HOMEPATH: home.slice(2), LOGONSERVER: "fixture", USERDOMAIN: "fixture",
    USERNAME: "fixture", NODE_V8_COVERAGE: "", HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home,
    XDG_CONFIG_HOME: home, XDG_CACHE_HOME: home,
    XDG_DATA_HOME: home, XDG_STATE_HOME: home, TEMP: temp, TMP: temp, TMPDIR: temp,
    PI_CODING_AGENT_DIR: agent, PI_CODING_AGENT_SESSION_DIR: sessions, GIT_CEILING_DIRECTORIES: root,
    PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1", TERM: "xterm-256color", COLORTERM: "truecolor",
    PI_TUI_FIXTURE_SDK: sdkPath,
  };
  const preload = ["--no-warnings", "--import", pathToFileURL(join(testDir, "tui-preload.mjs")).href];
  writeFileSync(join(agent, "settings.json"), JSON.stringify({ theme: "dark", quietStartup: true, enableAnalytics: false,
    defaultProvider: provider, defaultModel: "gpt-5.6-luna", retry: { enabled: false }, compaction: { enabled: false } }));
  writeFileSync(fixture, `import { appendFileSync } from "node:fs";
const mark = (value) => appendFileSync(${JSON.stringify(events)}, JSON.stringify(value) + "\\n");
export default function (pi) {
  pi.on("session_start", (event, ctx) => {
    const single = pi.getCommands().filter(x => x.name === "gpt").length === 1;
    mark(ctx.hasUI && process.env.PI_OFFLINE === "1" && single ? event.reason : "bad-session");
    if (event.reason === "reload") delete process.env.PI_OFFLINE;
  });
  pi.on("session_shutdown", (event) => mark("shutdown-" + event.reason));
  pi.on("input", () => { mark("unexpected-turn"); return { action: "handled" }; });
  pi.registerCommand("tui-fixture-unlock", { handler: async () => { delete process.env.PI_OFFLINE; mark("unlock"); } });
  pi.registerCommand("tui-fixture-advance", { handler: async () => {
    const now = Date.now, monotonic = performance.now.bind(performance);
    Date.now = () => now() + 20000;
    performance.now = () => monotonic() + 20000;
    mark("advanced");
  } });
  pi.registerCommand("tui-fixture-lock", { handler: async () => { process.env.PI_OFFLINE = "1"; mark("lock"); } });
}
`);
  const count = name => log().filter(value => value === name).length;
  function log() {
    const content = readFileSync(events, "utf8");
    const list = content.split("\n").slice(0, -1).map(line => JSON.parse(line));
    const unexpected = list.find(value => !fixtureEvents.has(value));
    const safeError = ["bad-session", "unexpected-turn", "process-blocked", "network-blocked", "listen-blocked", "fetch-blocked",
      "remove-blocked"].find(value => value === unexpected);
    need(unexpected === undefined, safeError ? `isolation or lifecycle assertion: ${safeError}` : "unexpected lifecycle event");
    return list;
  }
  const raw = () => [readFileSync(auth, "utf8"), existsSync(labels) ? readFileSync(labels, "utf8") : undefined];
  return { env, preload, project, agent, sessions, fixture, events, count, log, raw };
}

function checkDisk(ws, active, standby, aliases) {
  const [data, labels] = ws.raw();
  const auth = JSON.parse(data);
  const expected = new Map([[provider, active], ...(standby ? [[parked(standby.accountId), standby]] : [])]);
  need(JSON.stringify(auth.openai) === JSON.stringify(unrelated), "unrelated provider was modified");
  need(Object.keys(auth).length === expected.size + 1, "account slot count mismatch");
  for (const [slot, fixture] of expected) {
    const value = auth[slot];
    need(value?.type === "oauth" && value.access === fixture.access && value.refresh === fixture.refresh &&
      value.accountId === fixture.accountId && (fixture === a ? value.expires === fixture.expires :
        Number.isFinite(value.expires) && value.expires > Date.now() + 300_000), "account slot or credential revision mismatch");
  }
  const map = labels === undefined ? {} : JSON.parse(labels);
  need(Object.keys(map).length === aliases.length && aliases.every(([fixture, alias]) => map[hash(fixture.accountId)] === alias),
    "alias map mismatch or extra data");
}

async function run() {
  const cli = process.argv[2];
  need((process.argv.length === 3 || (process.argv.length === 4 && captureMode)) && isAbsolute(cli ?? "") &&
    basename(cli) === "cli.js", "pass the absolute CLI path for Pi 1.12.0");
  const dist = basename(dirname(cli)) === "bundle" ? dirname(dirname(cli)) : dirname(cli);
  need(basename(dist) === "dist", "an installed Pi dist directory is required");
  need(process.platform === "win32" && Number(release().split(".")[2]) >= 18309, "Windows ConPTY (18309+) is required");
  const pkg = JSON.parse(readFileSync(join(dist, "..", "package.json"), "utf8"));
  need(pkg.name === "@earendil-works/pi-coding-agent" && pkg.version === "1.12.0" && statSync(cli).isFile() &&
    existsSync(join(dirname(cli), "index.js")), "Pi 1.12.0 CLI and SDK from the same package are required");
  const tools = join(testDir, ".tools", "node_modules");
  const require = createRequire(join(testDir, ".tools", "package.json"));
  for (const name of ["node-pty", "@xterm/headless", ...(captureMode ? ["@napi-rs/canvas"] : [])]) {
    const local = join(tools, name);
    need(existsSync(join(local, "package.json")) && realpathSync(require.resolve(name)).toLowerCase()
      .startsWith(realpathSync(local).toLowerCase() + "\\"), "use only offline dependencies in test/.tools/node_modules");
  }
  const systemRoot = process.env.SystemRoot;
  need(isAbsolute(systemRoot ?? ""), "Windows SystemRoot is missing");
  const ws = setup(cli, systemRoot);
  step = "isolation preflight";
  const probe = spawnSync(process.execPath, [...ws.preload, "--eval", "void 0"], {
    cwd: ws.project, env: { ...ws.env, PI_TUI_FIXTURE_PROBE: "1" }, stdio: ["ignore", "ignore", "pipe"], encoding: "utf8", timeout: 8_000,
  });
  const checkNumber = /\bTUI isolation check ([1-7]) failed\b/.exec(probe.stderr ?? "")?.[1];
  need(probe.status === 0 && !probe.error && ws.count("preflight") === 1,
    checkNumber ? `isolation check ${checkNumber} failed; Pi was not started` : "isolation not proven; Pi was not started");
  need(!existsSync(join(ws.agent, "auth.json")), "preflight must not create an authorization file");

  const pty = require("node-pty");
  const { Terminal } = require("@xterm/headless");
  const term = new Terminal({ allowProposedApi: true, ...wide, scrollback: 0 });
  step = "real Pi startup and GPT: main";
  // node-pty's ConPTY I/O worker only handles local named pipes. Give even that worker
  // our whitelist, not the caller's environment or injected Node flags.
  const threads = require("node:worker_threads");
  const Worker = threads.Worker;
  let proc;
  try {
    threads.Worker = class extends Worker {
      constructor(file, options) { super(file, { ...options, env: ws.env, execArgv: [], stdout: true, stderr: true }); }
    };
    proc = pty.spawn(process.execPath, [...ws.preload, cli, "--offline", "--no-approve", "--no-session",
      "--no-mcp", "--no-context-files", "--no-skills", "--no-prompt-templates", "--no-themes", "--no-builtin-tools",
      "--no-extensions", "-e", ws.fixture, "-e", join(repo, "index.ts"), "--agent-dir", ws.agent, "--session-dir", ws.sessions,
      "--model", `${provider}/gpt-5.6-luna`], {
      name: ws.env.TERM, cwd: ws.project, env: ws.env, cols: term.cols, rows: term.rows, useConpty: true,
    });
  } finally {
    threads.Worker = Worker;
  }
  let exit;
  const out = proc.onData(data => term.write(data));
  const ended = proc.onExit(event => { exit = event; });
  close = () => {
    out.dispose();
    ended.dispose();
    if (!exit && Number.isSafeInteger(proc.pid) && proc.pid > 0) {
      // node-pty's Windows kill() can fork a console-list helper with the parent environment.
      // Only signal our Pi child; the harness exit releases its own ConPTY handles.
      try { process.kill(proc.pid); } catch (error) { if (error.code !== "ESRCH") throw error; }
    }
    term.dispose();
  };
  const rows = () => viewport(term).map(line => line?.translateToString(true).trim() ?? "");
  const shows = pattern => rows().some(line => typeof pattern === "string" ? line.includes(pattern) : pattern.test(line));
  const option = (line, text) => line === text || line === `→ ${text}`;
  const select = (...items) => {
    const lines = rows();
    const positions = items.map(text => lines.findLastIndex(line => option(line, text)));
    return positions[0] >= 0 && positions.every((n, i) => i === 0 || n === positions[i - 1] + 1);
  };
  const selected = text => rows().includes(`→ ${text}`);
  async function until(predicate, label, ending = false) {
    const deadline = Date.now() + 8_000;
    do {
      ws.log();
      if (predicate()) return;
      if (exit && !ending) break;
      await delay(35);
    } while (Date.now() < deadline);
    need(false, label);
  }
  async function keys(...parts) {
    for (const key of parts) {
      need(!exit, "Pi exited before keys were sent");
      proc.write(key);
      await delay(key === esc ? 130 : 75);
    }
  }
  const submit = value => keys(value, enter);
  const footer = name => shows(new RegExp(`(?:^|\\s)GPT: ${name}(?:\\s|$)`));
  const row = (kind, name) => `${kind} · ${name} · Valid`;
  const mainRow = name => row("Current", name), standbyRow = name => row("Backup", name);
  const rootPage = (active, backup) => shows(rootPrefix) && select(mainRow(active), ...(backup ? [standbyRow(backup)] : []), add);
  const rootReady = (active, backup) => until(() => rootPage(active, backup), "root title or account rows were not rendered");
  const open = async (active, backup, command = "/gpt") => { await submit(command); await rootReady(active, backup); };
  const menuReady = async backup => until(() => !shows(rootPrefix) && (backup ? select(use, rename, login, remove) :
    select(rename, login) && !shows(remove) && !shows(use)), "account submenu was not rendered or options are out of order");
  const account = async backup => { await keys(...(backup ? [down] : []), enter); await menuReady(backup); };
  const pick = async (text, index) => {
    await keys(...Array(index).fill(down));
    await until(() => selected(text), "keyboard did not select the target row");
    await keys(enter);
  };
  const confirmReady = (title, action) => until(() => shows(title) && selected(back) && confirmationLine() === action,
    "confirmation target mismatch, or Back is not default with confirm second");
  const switchReady = (from, to) => confirmReady(`Switch account · ${from} → ${to}`, confirmSwitch);
  const removeReady = name => confirmReady(`Remove "${name}"?`, confirmRemoval);
  function confirmationLine() {
    const lines = rows();
    const i = lines.findLastIndex(line => option(line, back));
    const item = lines[i + 1]?.replace(/^→ /u, "");
    return i >= 0 && [confirmSwitch, confirmRemoval].includes(item) ? item : undefined;
  }
  const confirm = async () => { const item = confirmationLine(); await pick(item, 1); };
  const aliasReady = title => until(() => shows(inputHint) && shows(title) && !shows(rootPrefix), "did not enter the matching Pi alias input");
  const authReady = count => until(() => shows(authTitle) && shows(authHint) && shows("(input hidden).") && shows("Esc cancel") && ws.count("safe-dialog") === count &&
    ws.count("callback-blocked") === count, "did not enter the native browserless LoginDialogComponent directly");
  async function authSubmit(code) {
    await keys(code);
    need(shows(authTitle) && !shows(code) && !shows(/https?:\/\//i), "authorization screen exposed a link or input");
    await keys(enter);
  }
  const closed = name => until(() => footer(name) && !shows(rootTitle) && !shows(selectorHint) && !shows(inputHint) && !shows(authTitle),
    "menu did not close or footer mismatch");
  const unchanged = before => need(ws.raw().every((value, i) => value === before[i]), "cancellation changed disk state");

  step = "first open in an empty directory and offline refusal";
  await until(() => ws.count("isolated") === 1 && ws.count("startup") === 1 && footer("signed out"), "single /gpt did not start or blank footer mismatch");
  const blank = ws.raw();
  need(Object.keys(JSON.parse(blank[0])).length === 0 && blank[1] === undefined, "Pi did not initialize an empty authorization store");
  await submit("/gpt");
  await until(() => shows("Not signed in") && selected(add), "first-add entry was not shown");
  await keys(enter);
  await aliasReady("Add current account");
  await submit("offline");
  await until(() => shows("Cannot sign in while offline"), "offline sign-in was not refused");
  unchanged(blank);
  need(ws.count("safe-dialog") === 0 && ws.count("callback-blocked") === 0, "offline attempt started authorization");
  writeFileSync(join(ws.agent, "auth.json"), JSON.stringify({ [provider]: a, openai: unrelated }));
  await until(() => footer("main"), "external first login was not observed");
  checkDisk(ws, a, undefined, []);
  const initial = ws.raw();
  step = "ignored arguments, root menu Esc";
  await open("main", undefined, "/gpt add ignored");
  need(selected(mainRow("main")) && shows(ignoredNotice) && !shows(standbyRow("ignored")), "root default row or ignored-arguments notice mismatch");
  await keys(esc);
  await closed("main");
  unchanged(initial);

  step = "offline quota is read-only";
  await open("main");
  await pick("Personal quota", 2);
  await until(() => shows("No queries in offline mode"), "offline quota notice was not shown");
  await keys(enter, esc);
  await rootReady("main");
  await keys(esc);
  await closed("main");
  need(ws.count("usage") === 0, "quota was queried while offline");
  step = "current account menu and cancelled add alias";
  await open("main");
  await account(false);
  await keys(esc);
  await rootReady("main");
  await pick(add, 1);
  await aliasReady("Add backup account");
  await keys("discarded", esc);
  await rootReady("main");
  await keys(esc);
  await closed("main");
  unchanged(initial);

  step = "Esc during add authorization, then add backup account";
  await submit("/tui-fixture-unlock");
  await until(() => ws.count("unlock") === 1, "test extension did not enable synthetic authorization");
  await open("main");
  await pick(add, 1);
  await aliasReady("Add backup account");
  await submit("discarded");
  await authReady(1);
  await keys(esc);
  await aliasReady("Add backup account"); // OAuth Esc goes to its immediate parent, the add alias input.
  unchanged(initial);
  await keys(esc);
  await rootReady("main");
  await pick(add, 1);
  await aliasReady("Add backup account");
  await submit("work");
  await authReady(2);
  await authSubmit("tui-add-fixture");
  await until(() => shows("Added backup account"), "add was not committed");
  await closed("main");
  checkDisk(ws, a, b, [[a, "main"], [b, "work"]]);

  step = "switch confirmation: default Back, Esc and confirm";
  const shots = new Map();
  const both = ws.raw();
  await open("main", "work", "/gpt work");
  need(selected(mainRow("main")) && shows(ignoredNotice), "arguments bypassed the menu or the ignore notice was missing");
  unchanged(both);
  await keys(esc);
  await closed("main");
  await open("main", "work");
  if (captureMode) {
    step = "root menu screenshot crop";
    shots.set("menu.png", capture(term, rootTitle, [rootTitle, /^→ Current · main · Valid$/u,
      /^Backup · work · Valid$/u, /^\+ Add account$/u, /^Personal quota$/u, /^↑↓\s+navigate\s+[^\s]+\s+select\s+[^\s]+\s+cancel$/i], systemRoot));
    step = "switch confirmation: default Back, Esc and confirm";
  }
  await account(true);
  await pick(use, 0);
  await switchReady("main", "work");
  if (captureMode) {
    step = "switch confirmation screenshot crop";
    // Accept only the short synthetic alias and known menu vocabulary, never arbitrary titles or descriptions.
    const title = /^Switch account · main → work$/u;
    const explanation = /^(?:All windows in the same Pi directory: later Codex requests may carry existing|conversation\. Sent requests are not replayed\.)$/u;
    shots.set("switch.png", capture(term, title, [title, explanation, /^→ Back$/u,
      /^Confirm switch$/u, /^↑↓\s+navigate\s+[^\s]+\s+select\s+[^\s]+\s+cancel$/i], systemRoot));
    step = "switch confirmation: default Back, Esc and confirm";
  }
  await keys(enter);
  await menuReady(true);
  unchanged(both);
  await pick(use, 0);
  await switchReady("main", "work");
  await keys(esc);
  await menuReady(true);
  unchanged(both);
  await pick(use, 0);
  await switchReady("main", "work");
  await confirm();
  await closed("work");
  checkDisk(ws, b, a, [[a, "main"], [b, "work"]]);

  step = "rename: Esc in input, then rename current and backup";
  let before = ws.raw();
  await open("work", "main");
  await account(false);
  await pick(rename, 0);
  await aliasReady('Rename "work"');
  await keys("discarded", esc);
  await menuReady(false);
  unchanged(before);
  await pick(rename, 0);
  await aliasReady('Rename "work"');
  await submit("office");
  await closed("office");
  checkDisk(ws, b, a, [[a, "main"], [b, "office"]]);
  await open("office", "main");
  await account(true);
  await pick(rename, 1);
  await aliasReady('Rename "main"');
  await submit("home");
  await until(() => shows('Renamed to "home"'), "backup alias was not committed");
  await closed("office");
  checkDisk(ws, b, a, [[a, "home"], [b, "office"]]);

  step = "short-screen pagination, exit without changing accounts";
  before = ws.raw();
  term.resize(80, 17);
  proc.resize(80, 17);
  await submit("/gpt");
  await until(() => select(mainRow("office"), add, "Next page"), "Next page entry missing");
  await pick("Next page", 2);
  await until(() => select(standbyRow("home"), add, "Previous page"), "Previous page entry missing");
  await pick("Previous page", 2);
  await until(() => select(mainRow("office"), add, "Next page"), "did not return to the first page");
  await keys(esc);
  await closed("office");
  unchanged(before);

  step = "narrow-screen switch, stepwise Esc from confirmation";
  term.resize(32, 20);
  proc.resize(32, 20);
  await open("office", "home");
  await account(true);
  await pick(use, 0);
  await switchReady("office", "home");
  await keys(esc);
  await menuReady(true);
  await keys(esc);
  await rootReady("office", "home");
  unchanged(before);
  await account(true);
  await pick(use, 0);
  await switchReady("office", "home");
  await confirm();
  term.resize(wide.cols, wide.rows);
  proc.resize(wide.cols, wide.rows);
  await closed("home");
  checkDisk(ws, a, b, [[a, "home"], [b, "office"]]);

  step = "reauthorize backup: Esc then update only backup credentials";
  before = ws.raw();
  await open("home", "office");
  await account(true);
  await pick(login, 2);
  await authReady(3);
  await keys(esc);
  await menuReady(true);
  unchanged(before);
  need(ws.count("exchange-1") === 1 && ws.count("exchange-2") === 0, "cancelled authorization must not exchange");
  if (!selected(use)) {
    // A parent may restore its cursor after Esc, or let Pi reset it to the first row.
    await keys(up, up, up);
  }
  await pick(login, 2);
  await authReady(4);
  await authSubmit("tui-renew-fixture");
  await until(() => shows('Updated authorization for "office"'), "reauthorization was not committed");
  await closed("home");
  checkDisk(ws, a, renewed, [[a, "home"], [b, "office"]]);
  await submit("/tui-fixture-lock");
  await until(() => ws.count("lock") === 1, "offline mode was not restored");

  step = "remove backup: default Back, Esc and confirm";
  before = ws.raw();
  await open("home", "office");
  await account(true);
  await pick(remove, 3);
  await removeReady("office");
  await keys(enter);
  await menuReady(true);
  unchanged(before);
  await keys(up, up, up);
  await pick(remove, 3);
  await removeReady("office");
  await keys(esc);
  await menuReady(true);
  unchanged(before);
  await keys(up, up, up);
  await pick(remove, 3);
  await removeReady("office");
  await confirm();
  await until(() => shows("Removed backup account"), "removal was not committed");
  await closed("home");
  checkDisk(ws, a, undefined, [[a, "home"]]);

  step = "single /gpt after reload, persisted state and exit";
  before = ws.raw();
  await submit("/reload");
  await until(() => ws.count("shutdown-reload") === 1 && ws.count("reload") === 1 && footer("home"), "reload lifecycle, command or footer mismatch");
  step = "quota widget, cached browsing, manual refresh and cooldown";
  const summary = /^GPT 5h left 8%\s+·\s+week left 68%$/u;
  await until(() => ws.count("usage") === 1 && shows(summary), "automatically fetched current quota was not shown");
  if (captureMode) shots.set("quota.png", capture(term, summary, [summary], systemRoot));
  await submit("/tui-fixture-advance");
  await until(() => ws.count("advanced") === 1, "simulated refresh interval did not advance");
  await open("home", undefined, "/gpt remove ignored");
  await pick("Personal quota", 2);
  await until(() => shows("week quota · 68% left") && shows("Enter Refresh"), "quota details or refresh hint were not shown");
  need(ws.count("usage") === 1, "browsing the cache issued an unexpected request");
  await keys(enter);
  await until(() => ws.count("usage") === 2 && shows("Last request · manual"), "manual refresh did not run");
  await keys(enter);
  await until(() => shows("cooling down"), "cooldown notice was not shown");
  await keys(esc);
  await rootReady("home");
  await keys(esc);
  await closed("home");
  term.resize(32, 20);
  proc.resize(32, 20);
  await until(() => shows(/^GPT 5h 8%\s+week 68%$/u), "narrow-screen quota information is incomplete");
  need(ws.count("usage") === 2, "duplicate request during cooldown");
  unchanged(before);
  await keys("\x04");
  await until(() => exit !== undefined, "Pi did not exit cleanly", true);
  need(exit.exitCode === 0 && ws.count("shutdown-quit") === 1, "exit status or lifecycle mismatch");
  unchanged(before);
  need(ws.count("safe-dialog") === 4 && ws.count("callback-blocked") === 4 && ws.count("exchange-1") === 1 &&
    ws.count("exchange-2") === 1, "synthetic authorization call count mismatch");

  if (captureMode) {
    step = "write validated crops";
    const dir = join(repo, "asserts");
    mkdirSync(dir, { recursive: true });
    for (const [name, png] of shots) writeFileSync(join(dir, name), png);
  }
  writeFileSync(1, `Pi 1.12.0 ConPTY acceptance passed; no real network, listener or browser${captureMode ? ", wrote menu and quota crops" : ""}.\n`);
}

let code = 0;
try { await run(); }
catch { code = 1; reportFailure(); }
finally { stop(code); }
