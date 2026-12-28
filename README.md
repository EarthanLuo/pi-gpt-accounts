# pi-gpt-accounts

Manual ChatGPT account switching for Pi's built-in `openai-codex` provider. The interactive UI is in Chinese. No model change, per-project settings, automatic rotation, or automatic retries.

## Install

Tested on Windows with Node 22.24.0 and Pi 1.12.0. Requires Node 22.19+ and Pi's regular file-backed authentication. Other platforms and Pi versions are unverified. Run in the checkout:

```sh
npm ci --ignore-scripts
pi install .
```

Run `/reload` once in each open Pi window. If you have no login yet, start with `/login openai-codex`. Your existing account appears as `main`; loading the extension does not rewrite it.

## Use

1. Run `/gpt add work` and finish Pi's browser login with the other ChatGPT account. If the browser picks the existing login, use the sign-in link in a private window. Esc cancels. Adding a backup does not switch away from the current account.
2. Run `/gpt work` or pick the other name in `/gpt`. Check the footer (`GPT: work`), then send a message. With a compatible `pi-gpt-quota` installed, check `/quota` too.
3. Run `/gpt main` to switch back. The footer and new requests in other Pi windows using the same agent directory follow the switch. Already dispatched requests keep their original authentication.

`/gpt rename home` renames the active account. `/gpt login work` renews only that account, checking the user and workspace. `/gpt remove work` asks for confirmation before removing an inactive login from the local store; this does not revoke it remotely. Use non-sensitive aliases (1–24 letters, numbers, `_`, `-`; start with a letter or number). They can appear in the UI and command history.

**Do not use `/login openai-codex` to add a second login.** That native command replaces the active credential. Native `/logout` removes the selected entry. There is no hidden duplicate to recover it from. Use `/gpt` to manage saved accounts. One login per distinct ChatGPT workspace is supported; different members of one workspace are not separate switch targets.

## Scope and storage

- The switch is global to one Pi agent directory (`PI_CODING_AGENT_DIR`, normally `~/.pi/agent`), including subagents that resolve credentials from it. It does not switch `openai`, the ChatGPT website, Codex CLI, API keys, or independent SDK credential stores. Use the standard Pi CLI; custom endpoints, linked files, and externally managed credential stores are unsupported.
- Stop any retries first. Other windows may be working: their next requests can send existing conversation context under the new account. Use separate sessions and agent directories for accounts that must stay isolated. The extension does not check plan eligibility or quota. Use accounts and workspaces you are authorized to use.
- Pi keeps the active OAuth credential in `auth.json` under `openai-codex`. Inactive OAuth credentials live in that same file as `pi-gpt-accounts:<workspace fingerprint>`; these can appear in Pi's logout list. `gpt-accounts.json` maps fingerprints to aliases without storing tokens. Treat both files as private. Pi's auth store is **not encrypted**. Keep the agent directory private, including its inherited Windows permissions. Do not commit, share, or copy these files to another machine.
- Pi 1.12's credential store lock serializes swaps and token rotation. A switch parks the latest active credential and moves the selected one into place in a single file replacement. Expiring backups are refreshed with Pi's OAuth method first. A failed refresh leaves the old selection in place. Recheck this storage contract and run the smoke test before upgrading Pi.
- In the TUI, file change checks run approximately once per second. A change of active workspace emits `pi-gpt-accounts:changed` without a payload; the optional quota extension can then discard an old result and request a new one. The switcher itself makes no quota queries.

## Verify from source

```sh
npm test
node --experimental-strip-types test/pi-smoke.mjs <path-to-pi-coding-agent/dist/index.js> [path-to-pi-gpt-quota]
```

The SDK check uses a temporary agent directory, synthetic credentials, an in-process UI adapter and simulated HTTP responses. It exercises Pi package loading, browser OAuth callbacks without launching a browser, cancellation, command dispatch, header selection across two runtimes, an external process switch, reload and, optionally, the quota widget. It is not a live subscription test. To verify a real installation, follow the three steps under **Use**. Reauthorize on a new machine instead of restoring credentials.
