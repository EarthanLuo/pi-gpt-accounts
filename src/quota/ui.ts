import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { QuotaGuard } from "../access.ts";
import { monitor } from "./monitor.ts";
import { details, statusLines } from "./view.ts";

const KEY = "pi-gpt-accounts:quota";
const results = { started: "started", joined: "already running", scheduled: "scheduled", cooldown: "cooling down", skip: "not started" };

// A discarded view must never block the account observer or the next poll.
function bestEffort(effect?: () => void) {
	try { effect?.(); } catch { /* The terminal may already be gone. */ }
}

export function personalQuota(ctx: ExtensionContext, supported: QuotaGuard) {
	let redraw: (() => void) | undefined;
	let dialog: { redraw: () => void; close: () => void } | undefined;
	let started = false;
	let mounted = false;
	let notice = "";
	const feed = monitor(ctx, () => { bestEffort(redraw); bestEffort(dialog?.redraw); }, supported);

	function start() {
		if (started || feed.state().offline) return;
		started = true;
		bestEffort(() => {
			ctx.ui.setWidget(KEY, (tui, theme) => {
				let cached: string[] | undefined;
				let columns = 0;
				function line(width: number) {
					const choices = statusLines(feed.state(), Date.now(), theme);
					const best = choices.find(text => visibleWidth(text) + 1 <= width);
					return best ? ` ${best}` : width >= 4 ? "/gpt" : width ? "…" : "";
				}
				redraw = () => {
					if (!cached) return;
					const text = line(columns);
					if (cached[0] === text) return;
					cached = [text];
					tui.requestRender();
				};
				return {
					invalidate() { cached = undefined; },
					render(width) {
						if (cached && columns === width) return cached;
						columns = width;
						return cached = [line(width)];
					},
				};
			}, { placement: "belowEditor" });
			mounted = true;
		});
		feed.start();
	}

	async function open() {
		notice = "";
		await ctx.ui.custom<void>((tui, theme, keys, done) => {
			let scroll = 0, limit = 0;
			let canRefresh = false;
			const hint = (id: "confirm" | "cancel" | "up" | "down") => {
				const key = keys.getKeys(`tui.select.${id}`)[0];
				return key === "escape" ? "Esc" : key === "enter" ? "Enter" : key === "up" ? "↑" : key === "down" ? "↓" : key ?? "";
			};
			const screen = { redraw: () => tui.requestRender(), close: () => done() };
			dialog = screen;
			return {
				invalidate() {},
				dispose() { if (dialog === screen) dialog = undefined; },
				handleInput(input) {
					if (dialog !== screen) return;
					if (keys.matches(input, "tui.select.cancel")) return done();
					if (keys.matches(input, "tui.select.up")) scroll = Math.max(0, scroll - 1);
					else if (keys.matches(input, "tui.select.down")) scroll = Math.min(limit, scroll + 1);
					else if (canRefresh && keys.matches(input, "tui.select.confirm")) {
						notice = `Refresh: ${results[feed.manual()]}`;
						scroll = 0;
					} else return;
					tui.requestRender();
				},
				render(width) {
					if (dialog !== screen || width < 1) return [];
					const back = `${hint("cancel")} Back`;
					const small = width < 24 || tui.terminal.rows < 10;
					const state = feed.state();
					canRefresh = !small && !state.offline;
					if (small) return [truncateToWidth(back, width)];
					const { status, rows } = details(state, Date.now());
					const lines = [`Current account · ${status}`, ...rows].flatMap(row => wrapTextWithAnsi(row, width - 2));
					const height = Math.max(1, tui.terminal.rows - 10);
					limit = Math.max(0, lines.length - height);
					scroll = Math.min(limit, scroll);
					const more = limit ? `  ${hint("up")}${hint("down")} ${scroll + 1}/${limit + 1}` : "";
					const help = canRefresh ? `${hint("confirm")} Refresh  ${back}` : back;
					return [theme.fg("accent", `Personal quota${more}`), ...lines.slice(scroll, scroll + height),
						...(notice ? [theme.fg("muted", notice)] : []), theme.fg("muted", help)]
						.map(text => truncateToWidth(` ${text}`, width));
				},
			};
		}, { blocked: { kind: "question", message: "Personal quota" } });
	}
	return {
		start, open, settled: feed.settled, credentialsChanged: feed.credentialsChanged,
		accountChanged() {
			notice = "";
			if (started) feed.accountChanged();
		},
		stop() {
			started = false;
			feed.stop();
			bestEffort(dialog?.close);
			dialog = undefined;
			redraw = undefined;
			if (mounted) bestEffort(() => ctx.ui.setWidget(KEY, undefined));
			mounted = false;
		},
	};
}
