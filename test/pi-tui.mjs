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
const rootTitle = /^GPT 账号 · 同一 Pi 目录的所有窗口$/u;
const rootPrefix = /^GPT 账号 · 同一 Pi\b/u;
const ignoredNotice = "已忽略参数，请从菜单选择。";
const wide = { cols: 80, rows: 30 };
const add = "＋ Add account", use = "Switch to this account", rename = "Rename", login = "Reauthorize", remove = "Remove backup account";
const back = "Back", confirmSwitch = "Confirm switch", confirmRemoval = "Confirm removal";
const selectorHint = /↑↓[^\n]*navigate[^\n]*select[^\n]*cancel/i;
const inputHint = /\bsubmit\b.*\bcancel\b/i;
const authTitle = /^登录 ChatGPT · (?:discarded|work|office)$/u;
const authHint = "也可粘贴回调网址并按 Enter（输入隐藏）。";
const captureMode = process.argv[3] === "--capture";
const parked = id => `pi-gpt-accounts:${hash(id)}`;
const hash = id => createHash("sha256").update(id).digest("hex").slice(0, 24);
const a = fake("workspace-A"), b = fake("workspace-B"), renewed = fake("workspace-B", 2);
const unrelated = { type: "api_key", key: "unrelated-fixture" };
const fixtureEvents = new Set(["preflight", "isolated", "startup", "unlock", "safe-dialog", "callback-blocked", "exchange-1",
  "exchange-2", "lock", "shutdown-reload", "reload", "usage", "advanced", "shutdown-quit"]);
let step = "参数或本地依赖";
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
  writeFileSync(2, `Pi TUI 验收未通过：${step}${label ? `：${label}` : ""}。\n`);
}
for (const event of ["uncaughtException", "unhandledRejection"]) {
  process.once(event, () => {
    try { reportFailure("测试运行器出现异步错误"); } finally { stop(1); }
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
    need(unexpected === undefined, safeError ? `隔离或生命周期断言：${safeError}` : "出现未约定的生命周期事件");
    return list;
  }
  const raw = () => [readFileSync(auth, "utf8"), existsSync(labels) ? readFileSync(labels, "utf8") : undefined];
  return { env, preload, project, agent, sessions, fixture, events, count, log, raw };
}

function checkDisk(ws, active, standby, aliases) {
  const [data, labels] = ws.raw();
  const auth = JSON.parse(data);
  const expected = new Map([[provider, active], ...(standby ? [[parked(standby.accountId), standby]] : [])]);
  need(JSON.stringify(auth.openai) === JSON.stringify(unrelated), "无关 provider 被改动");
  need(Object.keys(auth).length === expected.size + 1, "账号槽位数量不符");
  for (const [slot, fixture] of expected) {
    const value = auth[slot];
    need(value?.type === "oauth" && value.access === fixture.access && value.refresh === fixture.refresh &&
      value.accountId === fixture.accountId && (fixture === a ? value.expires === fixture.expires :
        Number.isFinite(value.expires) && value.expires > Date.now() + 300_000), "账号槽位或凭据版本不符");
  }
  const map = labels === undefined ? {} : JSON.parse(labels);
  need(Object.keys(map).length === aliases.length && aliases.every(([fixture, alias]) => map[hash(fixture.accountId)] === alias),
    "别名映射不符或含额外数据");
}

async function run() {
  const cli = process.argv[2];
  need((process.argv.length === 3 || (process.argv.length === 4 && captureMode)) && isAbsolute(cli ?? "") &&
    basename(cli) === "cli.js", "传入 Pi 1.12.0 的绝对 CLI 路径");
  const dist = basename(dirname(cli)) === "bundle" ? dirname(dirname(cli)) : dirname(cli);
  need(basename(dist) === "dist", "要求已安装的 Pi dist 目录");
  need(process.platform === "win32" && Number(release().split(".")[2]) >= 18309, "需要 Windows ConPTY（18309+）");
  const pkg = JSON.parse(readFileSync(join(dist, "..", "package.json"), "utf8"));
  need(pkg.name === "@earendil-works/pi-coding-agent" && pkg.version === "1.12.0" && statSync(cli).isFile() &&
    existsSync(join(dirname(cli), "index.js")), "要求同一安装包中的 Pi 1.12.0 CLI 和 SDK");
  const tools = join(testDir, ".tools", "node_modules");
  const require = createRequire(join(testDir, ".tools", "package.json"));
  for (const name of ["node-pty", "@xterm/headless", ...(captureMode ? ["@napi-rs/canvas"] : [])]) {
    const local = join(tools, name);
    need(existsSync(join(local, "package.json")) && realpathSync(require.resolve(name)).toLowerCase()
      .startsWith(realpathSync(local).toLowerCase() + "\\"), "仅使用 test/.tools/node_modules 中的离线依赖");
  }
  const systemRoot = process.env.SystemRoot;
  need(isAbsolute(systemRoot ?? ""), "缺少 Windows SystemRoot");
  const ws = setup(cli, systemRoot);
  step = "隔离预检";
  const probe = spawnSync(process.execPath, [...ws.preload, "--eval", "void 0"], {
    cwd: ws.project, env: { ...ws.env, PI_TUI_FIXTURE_PROBE: "1" }, stdio: ["ignore", "ignore", "pipe"], encoding: "utf8", timeout: 8_000,
  });
  const checkNumber = /\bTUI isolation check ([1-7]) failed\b/.exec(probe.stderr ?? "")?.[1];
  need(probe.status === 0 && !probe.error && ws.count("preflight") === 1,
    checkNumber ? `隔离校验 ${checkNumber} 失败，未启动 Pi` : "隔离未证实，未启动 Pi");
  need(!existsSync(join(ws.agent, "auth.json")), "预检不应创建授权文件");

  const pty = require("node-pty");
  const { Terminal } = require("@xterm/headless");
  const term = new Terminal({ allowProposedApi: true, ...wide, scrollback: 0 });
  step = "真实 Pi 启动及 GPT: main";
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
      need(!exit, "按键前 Pi 已退出");
      proc.write(key);
      await delay(key === esc ? 130 : 75);
    }
  }
  const submit = value => keys(value, enter);
  const footer = name => shows(new RegExp(`(?:^|\\s)GPT: ${name}(?:\\s|$)`));
  const row = (kind, name) => `${kind} · ${name} · 未过期`;
  const mainRow = name => row("当前", name), standbyRow = name => row("备用", name);
  const rootPage = (active, backup) => shows(rootPrefix) && select(mainRow(active), ...(backup ? [standbyRow(backup)] : []), add);
  const rootReady = (active, backup) => until(() => rootPage(active, backup), "没有渲染约定的根标题或账号行");
  const open = async (active, backup, command = "/gpt") => { await submit(command); await rootReady(active, backup); };
  const menuReady = async backup => until(() => !shows(rootPrefix) && (backup ? select(use, rename, login, remove) :
    select(rename, login) && !shows(remove) && !shows(use)), "没有渲染账号二级菜单或选项顺序不符");
  const account = async backup => { await keys(...(backup ? [down] : []), enter); await menuReady(backup); };
  const pick = async (text, index) => {
    await keys(...Array(index).fill(down));
    await until(() => selected(text), "键盘没有选中目标行");
    await keys(enter);
  };
  const confirmReady = (title, action) => until(() => shows(title) && selected(back) && confirmationLine() === action,
    "确认页目标不符，或没有默认返回与第二项确认");
  const switchReady = (from, to) => confirmReady(`切换账号 · ${from} → ${to}`, confirmSwitch);
  const removeReady = name => confirmReady(`移除「${name}」？`, confirmRemoval);
  function confirmationLine() {
    const lines = rows();
    const i = lines.findLastIndex(line => option(line, back));
    const item = lines[i + 1]?.replace(/^→ /u, "");
    return i >= 0 && [confirmSwitch, confirmRemoval].includes(item) ? item : undefined;
  }
  const confirm = async () => { const item = confirmationLine(); await pick(item, 1); };
  const aliasReady = title => until(() => shows(inputHint) && shows(title) && !shows(rootPrefix), "未进入相应的 Pi 原生别名输入");
  const authReady = count => until(() => shows(authTitle) && shows(authHint) && shows("Esc 取消") && ws.count("safe-dialog") === count &&
    ws.count("callback-blocked") === count, "未直接进入无浏览器的原生 LoginDialogComponent");
  async function authSubmit(code) {
    await keys(code);
    need(shows(authTitle) && !shows(code) && !shows(/https?:\/\//i), "授权界面暴露了链接或输入");
    await keys(enter);
  }
  const closed = name => until(() => footer(name) && !shows(rootTitle) && !shows(selectorHint) && !shows(inputHint) && !shows(authTitle),
    "菜单没有关闭或 footer 不符");
  const unchanged = before => need(ws.raw().every((value, i) => value === before[i]), "取消操作改动了磁盘");

  step = "空白目录首次打开及离线拒绝";
  await until(() => ws.count("isolated") === 1 && ws.count("startup") === 1 && footer("未登录"), "未启动单一 /gpt 及空白 footer");
  const blank = ws.raw();
  need(Object.keys(JSON.parse(blank[0])).length === 0 && blank[1] === undefined, "Pi 未初始化空白授权存储");
  await submit("/gpt");
  await until(() => shows("当前未登录") && selected(add), "未显示首次添加入口");
  await keys(enter);
  await aliasReady("添加当前账号");
  await submit("offline");
  await until(() => shows("离线模式下无法登录"), "离线登录未被拒绝");
  unchanged(blank);
  need(ws.count("safe-dialog") === 0 && ws.count("callback-blocked") === 0, "离线尝试启动授权");
  writeFileSync(join(ws.agent, "auth.json"), JSON.stringify({ [provider]: a, openai: unrelated }));
  await until(() => footer("main"), "未观察到外部首次登录");
  checkDisk(ws, a, undefined, []);
  const initial = ws.raw();
  step = "忽略参数，根菜单 Esc";
  await open("main", undefined, "/gpt add ignored");
  need(selected(mainRow("main")) && shows(ignoredNotice) && !shows(standbyRow("ignored")), "根菜单默认项或参数忽略提示不符");
  await keys(esc);
  await closed("main");
  unchanged(initial);

  step = "离线额度只读";
  await open("main");
  await pick("Personal quota", 2);
  await until(() => shows("No queries in offline mode"), "未显示离线额度提示");
  await keys(enter, esc);
  await rootReady("main");
  await keys(esc);
  await closed("main");
  need(ws.count("usage") === 0, "离线查询了额度");
  step = "当前账号菜单与取消添加别名";
  await open("main");
  await account(false);
  await keys(esc);
  await rootReady("main");
  await pick(add, 1);
  await aliasReady("添加备用账号");
  await keys("discarded", esc);
  await rootReady("main");
  await keys(esc);
  await closed("main");
  unchanged(initial);

  step = "添加授权 Esc，再添加备用账号";
  await submit("/tui-fixture-unlock");
  await until(() => ws.count("unlock") === 1, "测试扩展未启用合成授权");
  await open("main");
  await pick(add, 1);
  await aliasReady("添加备用账号");
  await submit("discarded");
  await authReady(1);
  await keys(esc);
  await aliasReady("添加备用账号"); // OAuth Esc goes to its immediate parent, the add alias input.
  unchanged(initial);
  await keys(esc);
  await rootReady("main");
  await pick(add, 1);
  await aliasReady("添加备用账号");
  await submit("work");
  await authReady(2);
  await authSubmit("tui-add-fixture");
  await until(() => shows("已添加备用账号"), "添加未提交");
  await closed("main");
  checkDisk(ws, a, b, [[a, "main"], [b, "work"]]);

  step = "切换确认：默认返回、Esc 和确认";
  const shots = new Map();
  const both = ws.raw();
  await open("main", "work", "/gpt work");
  need(selected(mainRow("main")) && shows(ignoredNotice), "参数绕过了菜单或未提示忽略");
  unchanged(both);
  await keys(esc);
  await closed("main");
  await open("main", "work");
  if (captureMode) {
    step = "根菜单截图裁剪";
    shots.set("menu.png", capture(term, rootTitle, [rootTitle, /^→ 当前 · main · 未过期$/u,
      /^备用 · work · 未过期$/u, /^＋ Add account$/u, /^Personal quota$/u, /^↑↓\s+navigate\s+[^\s]+\s+select\s+[^\s]+\s+cancel$/i], systemRoot));
    step = "切换确认：默认返回、Esc 和确认";
  }
  await account(true);
  await pick(use, 0);
  await switchReady("main", "work");
  if (captureMode) {
    step = "切换确认截图裁剪";
    // Accept only the short synthetic alias and known menu vocabulary, never arbitrary titles or descriptions.
    const title = /^切换账号 · main → work$/u;
    const explanation = /^同一 Pi 目录的所有窗口：后续 Codex 请求可能携带已有对话。已发请求不重放。$/u;
    shots.set("switch.png", capture(term, title, [title, explanation, /^→ Back$/u,
      /^Confirm switch$/u, /^↑↓\s+navigate\s+[^\s]+\s+select\s+[^\s]+\s+cancel$/i], systemRoot));
    step = "切换确认：默认返回、Esc 和确认";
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

  step = "重命名：输入 Esc 后重命名当前与备用";
  let before = ws.raw();
  await open("work", "main");
  await account(false);
  await pick(rename, 0);
  await aliasReady("重命名「work」");
  await keys("discarded", esc);
  await menuReady(false);
  unchanged(before);
  await pick(rename, 0);
  await aliasReady("重命名「work」");
  await submit("office");
  await closed("office");
  checkDisk(ws, b, a, [[a, "main"], [b, "office"]]);
  await open("office", "main");
  await account(true);
  await pick(rename, 1);
  await aliasReady("重命名「main」");
  await submit("home");
  await until(() => shows("已重命名为「home」"), "备用别名未提交");
  await closed("office");
  checkDisk(ws, b, a, [[a, "home"], [b, "office"]]);

  step = "短屏英文翻页，退出不修改账号";
  before = ws.raw();
  term.resize(80, 17);
  proc.resize(80, 17);
  await submit("/gpt");
  await until(() => select(mainRow("office"), add, "Next page"), "缺少下一页入口");
  await pick("Next page", 2);
  await until(() => select(standbyRow("home"), add, "Previous page"), "缺少上一页入口");
  await pick("Previous page", 2);
  await until(() => select(mainRow("office"), add, "Next page"), "未回到第一页");
  await keys(esc);
  await closed("office");
  unchanged(before);

  step = "窄屏切换，确认页逐级 Esc";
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

  step = "重新授权备用：Esc 后只更新备用凭据";
  before = ws.raw();
  await open("home", "office");
  await account(true);
  await pick(login, 2);
  await authReady(3);
  await keys(esc);
  await menuReady(true);
  unchanged(before);
  need(ws.count("exchange-1") === 1 && ws.count("exchange-2") === 0, "取消授权不应产生交换");
  if (!selected(use)) {
    // A parent may restore its cursor after Esc, or let Pi reset it to the first row.
    await keys(up, up, up);
  }
  await pick(login, 2);
  await authReady(4);
  await authSubmit("tui-renew-fixture");
  await until(() => shows("已更新「office」"), "重新授权未提交");
  await closed("home");
  checkDisk(ws, a, renewed, [[a, "home"], [b, "office"]]);
  await submit("/tui-fixture-lock");
  await until(() => ws.count("lock") === 1, "未恢复离线模式");

  step = "移除备用：默认返回、Esc 和确认";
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
  await until(() => shows("已移除备用账号"), "移除未提交");
  await closed("home");
  checkDisk(ws, a, undefined, [[a, "home"]]);

  step = "reload 后唯一 /gpt，持久状态与退出";
  before = ws.raw();
  await submit("/reload");
  await until(() => ws.count("shutdown-reload") === 1 && ws.count("reload") === 1 && footer("home"), "reload 生命周期、命令或 footer 不符");
  step = "额度 Widget、缓存浏览、手动刷新和冷却";
  const summary = /^GPT 5h left 8%\s+·\s+week left 68%$/u;
  await until(() => ws.count("usage") === 1 && shows(summary), "未显示自动获取的当前额度");
  if (captureMode) shots.set("quota.png", capture(term, summary, [summary], systemRoot));
  await submit("/tui-fixture-advance");
  await until(() => ws.count("advanced") === 1, "模拟刷新间隔未推进");
  await open("home", undefined, "/gpt remove ignored");
  await pick("Personal quota", 2);
  await until(() => shows("week quota · 68% left") && shows("Enter Refresh"), "未显示额度详情或刷新提示");
  need(ws.count("usage") === 1, "浏览缓存意外发出请求");
  await keys(enter);
  await until(() => ws.count("usage") === 2 && shows("Last request · manual"), "没有手动刷新");
  await keys(enter);
  await until(() => shows("cooling down"), "未提示冷却");
  await keys(esc);
  await rootReady("home");
  await keys(esc);
  await closed("home");
  term.resize(32, 20);
  proc.resize(32, 20);
  await until(() => shows(/^GPT 5h 8%\s+week 68%$/u), "窄屏额度信息不完整");
  need(ws.count("usage") === 2, "冷却期重复请求");
  unchanged(before);
  await keys("\x04");
  await until(() => exit !== undefined, "Pi 未正常退出", true);
  need(exit.exitCode === 0 && ws.count("shutdown-quit") === 1, "退出状态或生命周期不符");
  unchanged(before);
  need(ws.count("safe-dialog") === 4 && ws.count("callback-blocked") === 4 && ws.count("exchange-1") === 1 &&
    ws.count("exchange-2") === 1, "合成授权调用次数不符");

  if (captureMode) {
    step = "写入已验证的裁剪图";
    const dir = join(repo, "docs", "images");
    mkdirSync(dir, { recursive: true });
    for (const [name, png] of shots) writeFileSync(join(dir, name), png);
  }
  writeFileSync(1, `Pi 1.12.0 ConPTY 验收通过；无真实网络、监听或浏览器${captureMode ? "，已输出菜单和额度裁剪图" : ""}。\n`);
}

let code = 0;
try { await run(); }
catch { code = 1; reportFailure(); }
finally { stop(code); }
