# Developing pi-gpt-accounts

Start with the [operator contract](README.md) and [design rules](PHILOSOPHY.md). The extension is loaded from `index.ts`. It is not a provider and does not change Pi's request pipeline.

## State and boundaries

| Owner | State and lifetime | Invariant |
| --- | --- | --- |
| Pi `auth.json` | Persistent `openai-codex` OAuth credential, and backups at `pi-gpt-accounts:<key>` | At most one current credential; no duplicate or mismatched workspace slots. Other providers are preserved. |
| `gpt-accounts.json` | Persistent flat map from a 24-hex workspace key to a non-sensitive alias | No credential values. No second current-account pointer. Merge fresh data, retain unrelated fields. |
| `src/accounts.ts` | Converts Pi credentials to ephemeral profiles; materializes an accepted action | The legacy key is the first 24 hex characters of SHA-256 of the workspace, not an access token. Compare member and credential revision in memory. Never emit these tags. |
| `src/domain.ts` | Pure `plan(fresh, action, menu)` on metadata | A replacement must match member and workspace. Destructive changes require the selected credential version. Switches park the latest active token. A new need for renewal requires fresh consent. |
| `src/files.ts`, `src/permissions.ts` | File, lock, ACL and staging resources for one mutation | Do not overwrite malformed data, follow linked account files, or rewrite credentials on a rename. |
| `src/menu.ts`, `src/login.ts` | Live selections, hidden browser interaction and pending operation | No account data in commands, tools or session entries. Only an explicit selection starts a side effect. |
| `index.ts`, `src/access.ts`, `src/sync.ts` | Main-TUI session, one observer per file, last valid projection and a bounded availability refresh | Stop on session replacement or shutdown. Branches do not own accounts. A change of member/workspace or sign-in state emits an empty invalidation, not a snapshot. |
| `src/quota/` | Current account’s plan windows, request deadline, alarm, cooldown, details and `pi-gpt-accounts:quota` widget | TUI session only. Never select a login, query a backup, send a model request, persist usage or fetch a forecast. |

Expiry is estimated locally using the same five-minute threshold as Pi. Matching the issuer, workspace, optional `accountId` and user claims is a consistency check on trusted Pi credentials, **not** independent verification of the issuer or JWT signature. Workspace-based storage matches Pi's Codex account header and WebSocket pool. A native login by a different member of the same workspace can inherit that workspace's alias. Do not use a shared store or reuse a conversation to isolate people.

`plan` accepts copied profiles, not live credentials, a registry, a clock or a callback. A `switch` plan identifies a desired account and whether a refresh is needed, not whether one succeeded. `test/invariants.test.ts` demonstrates deterministic replay without executing an operation. The handler presents fixed messages derived from committed results. Only safe, local `AccountError` messages cross the UI boundary. No audit log, tool result, inspector dependency or generic invocation surface is created. A historical switch is not reproducible from a Pi transcript.

## Host contract and decisions

These decisions were checked against Pi **1.12.0** (`pi-coding-agent` and `pi-ai`, paths relative to each package's `dist/`).

| Evidence | Decision | Rejected alternative |
| --- | --- | --- |
| `core/auth-storage.js` serializes one provider modification at a time; `auth/resolve.js` rechecks expiry under its lock. | Use Pi's resolved `auth.json.lock` protocol and OAuth methods. Re-read both files while locked. Write all affected credential slots by one same-directory rename. | Calling `modify` twice exposes an intermediate state. A second store or model override could diverge from Pi. |
| `core/model-runtime.js`, `core/runtime-credentials.js`, `core/model-registry.js`: SDK hosts may inject another or read-only store. The public registry does not expose the backing file. | The single version-pinned `codex` guard checks the registry's runtime/store path and writable file-backend shape, without calling private methods or reading its data cache. Recheck at action time. | Guessing from `getAgentDir()` alone can write to an unrelated store. Resolving a credential to probe it could itself refresh it. This structural check is not protection from hostile code in the same process. |
| The original implementation collapsed duplicate workspace slots and rebuilt the entire alias document. | Reject duplicates; allocate non-identifying defaults around explicit aliases; preserve other keys. Read valid 0.1.0 files without a startup migration. | Picking one credential by timestamp would silently discard another login. |
| `auth/oauth/openai-codex.js` can include response bodies in errors; `login-dialog.js` normally echoes submitted text. | Retain Pi's browser, callback and input lifecycle, but render instructions instead of the URL, editor and code. Login deadline: five minutes, callback host limited to loopback. | Browser automation, a second OAuth client, returning raw errors, or saving unsubmitted drafts. |
| A refresh can spend the prior refresh token before a response arrives. | Under lock, wait for Pi's refresh with a 15-second timeout. Validate identity and expiry, then commit. A cancelled operation or conflicting alias edit keeps a valid rotation in its original backup if the lock and auth revision still match. | Refreshing outside the lock permits two consumers. Switching before refresh can activate an unusable account. Never retry an exchange merely to reconstruct an outcome. |
| Node's `0600` does not protect an inherited Windows DACL. | Before writing, use a fixed no-profile Windows PowerShell command with a minimal environment and a five-second timeout. Check NTFS, owner, inheritance, allowed principals and actual empty staging-file ACLs. Fail closed; never adjust existing permissions. | Changing ACLs after writing leaves a disclosure window. Arbitrary ACL migration is out of scope. |
| Pi's interactive confirm defaults to Yes. Earlier releases emitted `pi-gpt-accounts:changed`. | Select Back first; warn about conversation reuse. Keep the payload-free notification for listeners. Refresh Codex availability with `allowNetwork: false` if needed. | Arguments bypassing confirmation, provider hooks intercepting requests, or subscribing to our own event to invalidate usage. |

## Personal usage is a read-only consumer of the current login

The monitor is adapted from `pi-gpt-quota` 0.2.0 (see [MIT notice](src/quota/LICENSE)). There is no runtime link to that checkout. From 0.3.0 the other package only shows a public forecast. Each extension owns a separate below-editor row and its own request limits; neither knows which other widgets are mounted. A mixed installation with the old combined monitor would issue duplicate personal queries. Upgrade both before reloading.

- `sources.ts` asks Pi for native OAuth, not a backup slot or a credential from an event. The standard store, provider, current mode and online state are guarded at use. Only the fixed official usage GET receives the authorization and account header. No redirects or cookies. Stop at 256 KiB of streamed UTF-8 JSON and expose fixed error codes, not remote diagnostics. A second authorization resolution checks for silent changes. Before dispatch and publication, compare the resolved token’s transient digest to the current slot from a fresh, validated local observation. Never publish the digest in the catalog UI, event bus, transcript or quota snapshot.
- Pi 1.12.0 may renew and write the current credential during `getProviderAuth()`. The ten-second watchdog and job identity prevent a retired job from dispatching or publishing, but do not cancel Pi’s native renewal. In-flight resolutions serialize per registry in the loaded module. No extension can revoke an already issued request or make a network dispatch atomic with another process's file edits.
- `data.ts` accepts only valid primary/secondary windows and their actual durations. Absolute Unix seconds take precedence over a labeled relative estimate. `view.ts` hides expired percentages, distinguishes zero from unknown, and never infers a full balance on reset. `ui.ts` renders the same snapshot in the widget and the live `/gpt` → **Personal quota** screen. Enter on that screen requests a refresh. Browsing alone does not start one.
- `policy.ts` is a pure transition on synthetic inputs and explicit time. `poll.ts` owns a single abortable job; `monitor.ts` schedules one unref’d alarm. Five-minute interval, ten-minute maximum cache age, 15-second minimum gap, Codex settle after at least 60 seconds. Earlier reset times can advance a check. Failures drop values. Soft retries back off from one minute to 15 minutes; a manual check cannot bypass 429 or `Retry-After`. Server cooldowns survive a switch. Reset/expiry and local calendar boundaries redraw without inventing data.
- Invalidations arrive directly from the same observation as the account footer. Clear immediately on unknown or changed identity, debounce switches for 150 ms and space repeated switches. A rename or ordinary token rotation is not a switch. A changed credential can resume a paused login failure without emitting an identity event. Stop timers, streams, dialog and widget on teardown. Never replay a query from history.

## Transaction and recovery limits

1. The menu captures metadata. Browser login happens outside the file lock. The terminal shows progress while waiting to commit. Abort cancels a pending lock or preflight, not a completed commit.
2. `proper-lockfile` coordinates with Pi. Wait up to approximately 30 seconds with bounded backoff, heartbeat every 3 seconds and recheck directory identity before replacement and release. The extension refuses to reap an old lock. After a crash stop competing writers and let a fresh standard Pi instance handle its lock; do not blindly delete it.
3. Reject invalid UTF-8, duplicate JSON keys, oversized documents (8 MiB), linked files, changed revisions, conflicting names and ambiguous slots. Initialize empty, exclusive staging files in the target directory. Reserve 64 KiB of serialization headroom for switches. On Windows validate permissions before writing data or issuing a backup renewal. On Unix use owner-only creation mode. Keep the directory and all ancestor paths trusted.
4. Write, fsync, close and rename. Switch and reauthorization replace only `auth.json`; rename replaces only aliases. Add writes aliases first. Remove commits authorization deletion first and cleans the label last. There is **no** atomic transaction spanning both files or a remote OAuth server. Failure can leave an unused label. The catalog lists credentials, not unused labels. After a crash, private staging files can remain; never automatically promote one or send it with a bug report.
5. Re-read the catalog for the local footer. File observation is eventual; rapid changes can coalesce. A read error displays unknown and schedules one bounded recheck. Pi's request-time file revision checks, not footer polling, determine request authentication. No listener attaches to or retries an outstanding request.

The proof assumes cooperating writers on a local filesystem. Pi's own native writes are not replaced by this package. Pi 1.12's synchronous lock has a shorter stale threshold than the async lock. A suspended writer, an external edit between final check and rename, a power loss, a lost remote response or intervening native login/logout cannot be made transactional here. File fsync is not a directory durability guarantee. No protection against untrusted local code, clipboard capture, other clients' endpoints or other windows' active requests is implied.

## Verify without accounts

Use a trusted installation and checkout. From Git Bash set `PI_DIST` to the **absolute Windows-style** path to `@earendil-works/pi-coding-agent/dist` in Pi 1.12.0. All checks use newly created synthetic stores. No global Pi install or real account is needed for these tests. Test directories are not published and are not automatically cleaned by the runner.

```sh
npm ci --ignore-scripts
npm test
node test/typecheck.mjs "$PI_DIST/index.js"
node --experimental-strip-types test/pi-smoke.mjs "$PI_DIST/index.js"
# Optional: only with a trusted local pi-gpt-quota checkout
node --experimental-strip-types test/pi-smoke.mjs "$PI_DIST/index.js" ../pi-gpt-quota
```

`npm test` covers pure metadata, process races, stale/compromised locks, native rotation ordering, file failures, interruption and malformed stores. Windows checks include refusing a synthetic file with protected ACLs. The SDK tests use real runtime/auth code, in-memory UI responses, synthetic sessions and fake HTTP. They check in-flight SSE requests, request counts and authorization selection, native refresh, external switches, two competing Pi command sessions, branch navigation, resume, interrupted login, reload, teardown, child/RPC/read-only restrictions and personal quota, with or without the optional forecast extension. The test deliberately delays the old account's response, verifies an external switch while details are open, and recovers from HTTP 401 by reauthorizing the same member. Assertions inspect the event payload, transcript and presentation, not just the command return.

### Real terminal

Windows ConPTY (build 18309+), Node 22.24.0. Install the test-only helpers separately; the extension never loads them. The capture requires Windows monospace and Simplified Chinese system fonts.

```sh
npm install --prefix test/.tools --no-save --package-lock=false --ignore-scripts node-pty@1.1.0 @xterm/headless@6.0.0 @napi-rs/canvas@1.2.1
node --experimental-strip-types test/pi-tui.mjs "$PI_DIST/bundle/cli.js"
# Recreate the cropped PNGs only after a successful run
node --experimental-strip-types test/pi-tui.mjs "$PI_DIST/bundle/cli.js" --capture
```

The test creates a disposable home, project, session path and agent directory. It starts the actual Pi CLI with offline discovery, no project context or model tools and a fixture-only extension. The preload blocks sockets, listeners, browser launches and unexpected subprocesses. The fixed ACL check is allowed only for the fixture. Fixture commands enable simulated OAuth only after startup. The test starts without an auth file, checks first-run and offline refusal, then introduces a synthetic login. It sends keys to Pi and checks both files, cancellation, 32-column navigation, reload and exit. On reload the fixture enables a mock usage endpoint and advances both clocks to verify explicit refresh beyond the minimum gap. Only allowlisted menu and widget cells from xterm are rasterized; never save raw terminal output or a sign-in screen. These controls are test guards, not a sandbox for arbitrary extensions.

### 0.3.0 verification record

Windows 10 x64, Node 22.24.0, Pi 1.12.0, synthetic accounts and intercepted HTTP only.

- Strict type check and 68 tests passed. Tests cover delayed resolutions, changed slots, account invalidation and same-login recovery, cooldowns, clock changes, redaction and teardown, in addition to account transactions.
- Standalone SDK: zero forecast GETs. Verified native rotation at startup across shutdown: Pi retained the new credential, and the retired job issued no usage GET. Malformed aliases hid personal balances without reporting a logout.
- Combined SDK with the local 0.3.0 `pi-gpt-quota`: two widgets, one anonymous forecast request per runtime (startup and reload), no forecast traffic from switching or reauthorizing. Before reload, A → B → A → external B issued exactly four usage GETs. The delayed first response did not change the second account’s display. No transcript entries for either monitor.
- Real bundled CLI in Windows ConPTY: offline browsing, 80-column cached details, explicit refresh after the floor, cooldown, 32-column widget, reload and quit passed. No live logins, network responses, other platforms or clean-machine installation verified.

### Historical 0.2.0 verification record

Windows 10 x64 build 19045, Node 22.24.0, Pi 1.12.0, dark theme. Real terminal, synthetic sign-ins, mocked SSE/usage responses.

| Check | Observed result |
| --- | --- |
| Strict type check and `npm test` | Passed; 26 tests passed, none skipped. The near-full store refused renewal with zero refresh calls. |
| SDK without quota | 7 simulated requests, 11 payload-free invalidations and one native simulated refresh. Two competing commands produced one accepted switch, one stale refusal and matching footers. |
| SDK with quota | 7 simulated requests, 5 payload-free invalidations and one native simulated refresh. The delayed response for the previous account did not overwrite the new display. |
| ConPTY | Bundled and unbundled CLI passed. Both cropped menu images were byte-identical on repeat capture. |

No real browser, clipboard, server callback, subscription, WebSocket transport, OS crash or cross-machine recovery was tested. Repeat the host tests before changing the Pi version guard.
