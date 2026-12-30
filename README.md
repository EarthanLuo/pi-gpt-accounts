# pi-gpt-accounts

**Check the current ChatGPT plan’s remaining quota and choose which workspace Pi uses for its next Codex request.**

Suppose Pi already uses your personal workspace, `main`. Add `work` without replacing `main`, then choose when to switch. Open `/gpt` in the interactive terminal. All menus, status, prompts and warnings are in English.

![Pi’s GPT menu with main as current, work as backup, Add account and Personal quota](asserts/menu.png)

**New in 0.3.0:** online main terminals automatically query the **current** Codex login at startup, even without `pi-gpt-quota`. The extension sends its OAuth authorization and workspace ID to `https://chatgpt.com/backend-api/wham/usage` only. Pi may renew the current login while resolving it. No chat content, aliases or backup credentials go in a usage request. Use `pi --offline` or disable this package to avoid automatic queries. There is no forecast or third-party request here.

If you also use `pi-gpt-quota`, update **both** checkouts before `/reload`. Older versions of that extension still poll personal usage. From 0.3.0, `/quota` and its separate widget show only the community forecast. Neither package requires the other.

**This changes a shared login, not the conversation.** All Pi windows and workers using the same agent directory can pick up the new account. Later requests, including Pi’s own retries, can send existing conversation content under it. Stop other work first. Use separate private agent directories **and separate sessions** for workspaces that must stay isolated. Never share the directory with an untrusted extension or a custom Codex endpoint in another window.

## Try it from a checkout

This is the local **0.3.0** working tree, not a published release. Tested on Windows 10 x64, Node 22.24.0 and Pi **1.12.0**. Requires Node 22.19+ and the stock Pi 1.12.0 CLI with its built-in `openai-codex` provider and regular writable file store. The version check deliberately fails closed. Other platforms are unverified.

On Windows use a private agent directory on a fixed local NTFS drive. Before a write the extension runs a fixed, read-only Windows PowerShell ACL check without a profile. It requires inherited file permissions, a trusted owner and directory access limited to the user, Administrators, SYSTEM and creator-owner rules. It never changes permissions. Do **not** loosen protected ACLs to make a check pass.

From the checkout, if this extension isn't already registered:

```sh
npm ci --ignore-scripts
pi -e ./index.ts
```

For a **disposable, offline** first look instead, in Git Bash:

```sh
trial="$(mktemp -d)" && pi --agent-dir "$(cygpath -w "$trial")" --offline --no-session \
  --no-mcp --no-builtin-tools --no-context-files --no-skills --no-prompt-templates \
  --no-themes --no-extensions -e ./index.ts
```

Type `/gpt`. An empty store shows **Not signed in**. Press Esc to exit without adding anything. This trial does not copy your logins. Do not send prompts; `--offline` is not a network sandbox. For a full demonstration without real accounts, run the [isolated TUI test](DEVELOPMENT.md#real-terminal).

For persistent use from this checkout, run `pi install .` once after installing dependencies. If already registered, skip installation. Run `/reload` in each open window. Do not load both a package and its entry file. To stop using the extension, remove the local package registration with `pi remove .` from the same checkout and reload. This does **not** clear saved credentials.

## Check what is left on `main`

![The independent widget below the editor showing 8% of the five-hour allowance and 68% of the weekly allowance left](asserts/quota.png)

1. In an online terminal with a current built-in `openai-codex` login, check the line below the editor. This example has 8% left for the five-hour window. Only windows returned by ChatGPT appear. This is not API credit, context space or a per-model guarantee.
2. Choose `/gpt` → **Personal quota** for the cached result, reset times, last request and next scheduled check. Use ↑↓ to scroll. Opening the page sends no request. Press **Enter** there to request a refresh, or **Esc** to return. Leaving the page does not stop an already started refresh.
3. `↻` shows a local reset time; `~` means it was estimated. **Pending** at the boundary does not mean the plan is full. A failed or expired reading hides the old percentages. If a login is required, add or reauthorize it in `/gpt`.

Automatic checks normally run every five minutes. A reset, a Codex conversation ending at least one minute after the last request, or a detected account switch can bring the next check forward. Switching clears the old balance first. Manual refresh respects a 15-second minimum gap, rate limits and server retry instructions. Repeated requests join any check already running. Sign-in and provider errors pause automatic checks; after fixing the login, use **Enter** in **Personal quota** to retry. Checks never switch accounts.

## Add `work` without switching

1. In an online Pi window, open `/gpt`. Your existing single login appears as **Current · main**. If you have none, add your first account as `main`; only when there is no current login does adding make it current.
2. Choose **+ Add account**, enter `work`, and complete Pi’s browser sign-in for a different workspace. Check the browser’s selected user and workspace. You can copy the login link using the key shown and open it in a private browser window. Prefer the automatic loopback callback. If necessary, paste the redirect into the **hidden login input only**, never into chat. Use a trusted terminal; other extensions can observe keystrokes and clipboard contents may persist.
3. Check that the footer still says **GPT: main**. Open `/gpt` again: **Backup · work** is the backup. **Valid / Expiring soon / Expired** describe the locally stored expiry, not a live access or quota check.

**Do not use `/login openai-codex` to add a second login.** Pi's command replaces the active credential. Native `/logout` removes the selected local entry, including backups listed under internal provider names. Neither is an undo mechanism. Only use accounts you are authorized to use.

## Switch and switch back

Open `/gpt` → **Backup · work** → **Switch to this account**. Read the scope, move off the default **Back**, then choose **Confirm switch**. Look for **GPT: work**. To undo, repeat with **Backup · main**. The extension does not change the model, the separate `openai` provider, Codex CLI or the website. It never sends, cancels or replays a model request.

![Switch confirmation from main to work warning about shared context, with Back selected above Confirm switch](asserts/switch.png)

All images are crops of real Pi 1.12.0 dark-theme terminal cells captured via Windows ConPTY. The accounts, OAuth exchanges and network responses are synthetic. No live account was used.

- **Rename:** select either account → **Rename**. Use a non-sensitive alias: 1–24 letters or numbers, with `_` or `-` allowed after the first character. Names are case-insensitively unique. `add`, `rename`, `login` and `remove` remain reserved. Aliases appear on screen.
- **Renew:** select the account → **Reauthorize**. Sign in as the same member of the same workspace. One target per workspace; two members of one workspace cannot be separate switch targets.
- **Remove:** choose a backup → **Remove backup account** → **Confirm removal**. This deletes the local backup for all windows, not the remote authorization. You must sign in again to restore it. The current login cannot be removed here.
- **Cancel:** Esc goes back one menu level; at the root it exits. Sign-in times out after five minutes. While saving, cancelling the wait stops a pending switch. A refresh already sent may have rotated the token, so Pi’s result is saved back to the backup when safe. A completed write cannot be cancelled.

## What runs, and where does the data go?

- The extension reads the two account files and checks for changes approximately once per second in the main TUI. Browsing does not sign in, renew, switch, write or query usage. There is no model tool, history replay, scheduled rotation or automatic response to quota limits. Old `/gpt` arguments are ignored; don't put personal information on the command line.
- Sign-in and, when confirmed, renewal use Pi’s OAuth flow with OpenAI. A backup within five minutes of expiry needs renewal before switching. Offline mode blocks sign-in and renewal here. Pi itself still owns authentication for its own requests.
- Pi's **unencrypted** `auth.json` contains the current `openai-codex` credential and one `pi-gpt-accounts:<fingerprint>` entry per backup. `gpt-accounts.json` maps workspace fingerprints to aliases only. Both live in the agent directory. Protect both files, any interrupted `.tmp` staging files, and the directory itself. Do not share, commit or move them between machines. Reauthorize on a new machine.
- The account widget and **Personal quota** share a session-only cache. Reload, session replacement and exit discard it. No quota history is written to disk or sent to the model. Queries do not run in RPC, print, JSON or child sessions. A separate window can take about a second to observe a switch. A change to the current member, workspace or sign-in state still emits `pi-gpt-accounts:changed` **without a payload** for existing listeners.

## If something goes wrong

| Symptom | What to do |
| --- | --- |
| Account or authorization changed | Another window may have committed first. Reopen `/gpt`, check the current row and decide again. |
| Renewal failed or could not be saved | The extension does not switch on failed renewal. The remote service may already have rotated the backup. Check `/gpt`, then reauthorize the affected account instead of repeatedly switching. |
| Removal succeeded but alias cleanup failed | The login is already removed. An unused alias is not a credential. Don't repeat the removal. |
| **GPT: status unknown**, conflicting slots or damaged files | Stop writes. Check the agent directory, permissions and configuration privately. Do not paste file contents into chat or use `/logout` to guess which entry to delete. Resolve conflicts offline with a trusted administrator. |
| Missing menu or stale model list | Use the main, idle Pi 1.12.0 TUI. Check for duplicate installations and reload. Runtime keys, custom endpoints, linked files and nonstandard credential stores are unsupported. |

See [design decisions](PHILOSOPHY.md), [developer guide and validation](DEVELOPMENT.md), [version history](CHANGELOG.md) and [issues](https://github.com/EarthanLuo/pi-gpt-accounts/issues). Report only redacted symptoms and version information.
