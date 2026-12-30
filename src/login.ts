import type { OAuthAuth, OAuthCredential } from "@earendil-works/pi-ai";
import { type ExtensionContext, LoginDialogComponent } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { AccountError, PROVIDER } from "./accounts.ts";
import { online } from "./access.ts";

// Let Pi manage the browser, callback, input and cancellation, but never render its
// URL, editable code or submitted-text preview (also keeps them out of TUI dumps).
export async function signIn(ctx: ExtensionContext, oauth: OAuthAuth, name: string, lifetime: AbortSignal) {
	if (!online()) throw new AccountError("Cannot sign in while offline.");
	if (process.env.PI_OAUTH_CALLBACK_HOST && !["127.0.0.1", "::1", "localhost"].includes(process.env.PI_OAUTH_CALLBACK_HOST)) {
		throw new AccountError("Sign-in only supports a localhost callback address. Check PI_OAUTH_CALLBACK_HOST.");
	}
	lifetime.throwIfAborted();
	const result = await ctx.ui.custom<OAuthCredential | "failed" | undefined>((tui, theme, keys, done) => {
		const stop = new AbortController();
		const copy = keys.getKeys("app.message.copy").join(" / ");
		const cancelKey = keys.getKeys("tui.select.cancel")[0]?.replace(/^escape$/, "Esc") ?? "Esc";
		const submitKey = keys.getKeys("tui.select.confirm")[0]?.replace(/^enter$/, "Enter") ?? "Enter";
		const title = theme.fg("accent", theme.bold(`Sign in to ChatGPT · ${name}`));
		let hint = "Preparing browser sign-in…";
		let settled = false;
		class PrivateDialog extends LoginDialogComponent {
			render(width: number) {
				return new Text(`${title}\n${hint}\n${cancelKey} cancel`, 1, 0).render(width);
			}
			dispose() { stop.abort(); }
		}
		const dialog = new PrivateDialog(tui, PROVIDER, () => {});
		const signal = AbortSignal.any([lifetime, dialog.signal, stop.signal]);
		const timer = setTimeout(() => stop.abort(), 5 * 60_000);
		timer.unref();
		function finish(value: OAuthCredential | "failed" | undefined) {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			signal.removeEventListener("abort", cancel);
			done(value);
		}
		function cancel() { finish(lifetime.aborted || dialog.signal.aborted ? undefined : "failed"); }
		signal.addEventListener("abort", cancel, { once: true });
		void Promise.resolve().then(() => {
			signal.throwIfAborted();
			if (!online()) throw new Error();
			return oauth.login({
				signal,
				async prompt(prompt) {
					signal.throwIfAborted();
					if (prompt.type === "select" && prompt.options.some(option => option.id === "browser")) return "browser";
					if (prompt.type !== "manual_code") throw new Error();
					hint = "Confirm the target account and workspace in the browser. " + (copy ? `Use ${copy} to copy the sign-in link.` : "") +
						`\nUse only a trusted terminal and extensions. You can also paste the callback URL and press ${submitKey} (input hidden).`;
					const waiting = prompt.signal ? AbortSignal.any([signal, prompt.signal]) : signal;
					waiting.throwIfAborted();
					const aborted = Promise.withResolvers<string>();
					const end = () => aborted.reject(new Error());
					waiting.addEventListener("abort", end, { once: true });
					try { return await Promise.race([dialog.showManualInput(""), aborted.promise]); }
					finally {
						waiting.removeEventListener("abort", end);
						hint = "Confirming authorization…";
						if (!signal.aborted) tui.requestRender();
					}
				},
				notify(event) {
					if (event.type !== "auth_url" || signal.aborted) return;
					if (!event.url.startsWith("https://auth.openai.com/oauth/authorize?")) { stop.abort(); return; }
					dialog.showAuth(event.url);
				},
			});
		}).then(value => finish(signal.aborted ? undefined : value), () => finish("failed"));
		return dialog;
	}, { blocked: { kind: "auth", message: "Sign in to ChatGPT" } });
	if (result === "failed") throw new AccountError("ChatGPT sign-in failed or timed out. The local authorization was not replaced. Check your network and try again.");
	return result;
}
