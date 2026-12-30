# Account management principles

**A human chooses a workspace; Pi owns the authorization and the next request.** The extension must not decide that another identity is preferable because a request failed, a plan expired or an account ran out of quota.

1. **One job.** Manage the built-in Codex login, not models, billing, sessions, requests or the separate `openai` provider. A quota display is a consumer, never a controller.
2. **One owner per fact.** The current credential is the `openai-codex` slot in Pi’s store. A workspace can occupy exactly one slot. Aliases belong to the local user, not a project or conversation. Menus, comparison tags and watchers die with the live TUI.
3. **One transition.** Run the same pure planner against a freshly read snapshot for every mutation. Confirm a target, not an array index. Keep browser interaction outside the file lock; keep a potentially single-use renewal and its persistence inside it.
4. **Authority at use.** No model tools, argument actions or headless dialogs. Require the main, idle TUI, supported Pi store and official provider. Do not turn an unrecognized credential into an empty store. A shared directory is a trust boundary, not a sandbox.
5. **Browse first.** `/gpt` always starts at the root for a supported idle session. Nothing happens merely because an account is highlighted. Show scope, full target and local expiry before action; make Back the default for switch and removal.
6. **Inspect without executing.** The user can inspect the live account roles and local expiry. Developers can run `plan` on copied synthetic metadata. Do not record logins, construct fake tool calls, expose a replay endpoint or keep a second history. Missing historical evidence stays unknown.
7. **Report the commit, not the intention.** File replacement commits a switch. Distinguish no change, cancellation, failure before commit, a saved renewal without activation, and a committed removal with incomplete alias cleanup. Never print remote error bodies or raw filesystem exceptions.
8. **Own the lifetime.** Bound waits and release watchers. A cancelled browser login must not write. If a refresh has already been sent, losing its response may destroy access: preserve a verified rotation in its old slot when safe, without switching on teardown.
9. **Prove the negative case.** A success test needs a corresponding refusal, failure or cancellation. Verify disk state, outgoing synthetic headers, the active TUI, lifecycle, absent events and absence of identity data, not just return values. Retest the host adapter before supporting another Pi release.

See [implementation and failure boundaries](DEVELOPMENT.md) and [operator instructions](README.md).
