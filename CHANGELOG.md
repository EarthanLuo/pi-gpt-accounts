# Changelog

## [0.3.0] — Unreleased

- **Network behavior change:** the online main TUI automatically checks the current ChatGPT plan through Pi's built-in Codex authorization. This can trigger a native OAuth renewal. `--offline` disables usage monitoring.
- Move the personal quota widget, cache, manual refresh and automatic checks from `pi-gpt-quota` into this package. Use `/gpt` → **Personal quota** instead of `/quota`. No backup queries, automatic switching, new credentials, settings or migration.
- Clear old usage on observed account changes and unreadable stores. Do not share usage over the event bus. Keep the payload-free `pi-gpt-accounts:changed` notification for compatibility.
- Upgrade `pi-gpt-quota` to 0.3.0 as well if installed, so it only queries the community forecast and does not duplicate usage requests.
- Use English for account status, prompts, warnings and diagnostics. Move screenshots to `asserts/`.

## [0.2.0]

- **Breaking:** `/gpt` is menu-only. Old arguments open the root with a notice, without executing the requested action. Argument completion is gone. Select an account first; rename works for both current and backup accounts. Switching and removal require an explicit confirmation with Back selected by default.
- Use English labels for menu actions, pagination and confirmations. Keep account status, prompts and warnings in Chinese.
- Show current/backup roles and local expiry. Hide login input and redirect details. Scope login, progress, file observers and cancellation to the main TUI. Never restore account actions from history.
- Reject duplicate slots, stale destructive confirmations, mismatched members, invalid data, unsupported backends and unexpected renewal requests. Keep the latest active rotation and atomically swap both slots. Distinguish partial cleanup and uncertain remote outcomes.
- Keep the 0.1.0 storage keys and alias map. Unnamed accounts no longer display workspace fingerprint fragments. The empty invalidation event now also detects an observed change of member within a workspace.
- Limit the storage adapter to Pi 1.12.0. Windows writes require a private NTFS directory, inherited file permissions and a successful local Windows PowerShell ACL check. Unsupported stores are not migrated. See [requirements and recovery](README.md).
- Add synthetic fault and concurrency tests, SDK/optional quota integration checks, Windows ConPTY coverage and real menu captures. No new runtime npm dependency beyond Pi-provided peers.

## [0.1.0]

- Initial shared ChatGPT account switching, account aliases, browser login, backup management, footer and optional quota invalidation.
