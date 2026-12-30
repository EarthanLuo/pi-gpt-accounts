import type { Theme } from "@earendil-works/pi-coding-agent";
import type { QuotaWindow } from "./data.ts";
import type { State } from "./monitor.ts";
import { blockedUntil, expired, manualAt, nextAt, type Trigger } from "./policy.ts";
import type { Failure } from "./sources.ts";

const failures: Record<Failure, string> = {
	changed: "Account changed", login: "Login required", unsupported: "Account unavailable", offline: "Offline",
	timeout: "Timed out", network: "Connection failed", invalid: "Invalid response", rate: "Rate limited",
	service: "Service unavailable", http: "Request failed", empty: "No data",
};
const reasons: Record<Trigger, string> = {
	startup: "startup", periodic: "scheduled", reset: "reset", retry: "retry", account: "account change",
	manual: "manual", settled: "conversation end",
};
const pad = (n: number) => String(n).padStart(2, "0");
const clock = (d: Date) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
function exact(time: number) {
	if (!Number.isFinite(time) || Math.abs(time) > 8.64e15) return "time out of range";
	const d = new Date(time);
	const offset = -d.getTimezoneOffset(), abs = Math.abs(offset);
	const zone = `UTC${offset < 0 ? "-" : "+"}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${clock(d)}:${pad(d.getSeconds())} ${zone}`;
}
function local(time: number, now: number, compact: boolean) {
	const d = new Date(time), today = new Date(now);
	if (d.toDateString() === today.toDateString()) return clock(d);
	today.setDate(today.getDate() + 1);
	if (d.toDateString() === today.toDateString()) return (compact ? "tmrw " : "tomorrow ") + clock(d);
	return `${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${clock(d)}`;
}
function duration(seconds: number) {
	if (seconds === 604800) return "week";
	if (seconds % 86400 === 0) return `${seconds / 86400}d`;
	if (seconds % 3600 === 0) return `${seconds / 3600}h`;
	return seconds % 60 === 0 ? `${seconds / 60}m` : `${seconds}s`;
}
function label(w: QuotaWindow, windows: QuotaWindow[]) {
	const duplicate = windows.some(other => other.slot !== w.slot && other.seconds === w.seconds);
	return (duplicate ? `${w.slot} ` : "") + duration(w.seconds);
}
const elapsed = (w: QuotaWindow, now: number) => w.resetAt !== undefined && w.resetAt <= now;
function remaining(w: QuotaWindow, now: number) {
	if (elapsed(w, now)) return "Pending";
	if (w.remaining > 0 && w.remaining < 1) return "<1%";
	if (w.remaining < 100 && w.remaining >= 99.5) return "<100%";
	return `${Math.round(w.remaining)}%`;
}
function unavailable({ quota: s, offline }: State, now: number) {
	if (offline) return "Offline";
	if (s.problem && !s.loading) return failures[s.problem.code];
	if (s.next?.reason === "account" && now < blockedUntil(s)) return "Backing off";
	if (expired(s, now)) return "Expired";
	if (!s.data) return s.loading ? "Loading…" : "Pending";
	if (!s.data.length) return "No data";
}

// Choose a complete line rather than clipping a percentage, date or slot qualifier.
export function statusLines(state: State, now: number, theme: Pick<Theme, "fg">) {
	const issue = unavailable(state, now);
	const { data } = state.quota;
	const dim = (text: string) => theme.fg("dim", text);
	const muted = (text: string) => theme.fg("muted", text);
	if (issue || !data) {
		const text = muted(`GPT quota: ${issue}`);
		return issue === failures.login ? [`${text} /gpt`, text] : [text];
	}
	function segment(w: QuotaWindow, windows: QuotaWindow[], size: "wide" | "short" | "minimal") {
		const color = elapsed(w, now) ? "dim" : w.remaining === 0 ? "error" : w.remaining <= 10 ? "warning" : "accent";
		const reset = size !== "minimal" && w.resetAt !== undefined && !elapsed(w, now)
			? dim(` ↻${size === "wide" ? " " : ""}${w.estimated ? "~" : ""}${local(w.resetAt, now, size !== "wide")}`) : "";
		return muted(label(w, windows) + (size === "wide" ? " left " : " ")) + theme.fg(color, remaining(w, now)) + reset;
	}
	return (["wide", "short", "minimal"] as const).map(size => muted("GPT ") +
		data.map(w => segment(w, data, size)).join(size === "wide" ? dim("  ·  ") : "  "));
}

export function details(state: State, now: number) {
	const { quota: s } = state;
	const issue = unavailable(state, now);
	const status = issue ?? (s.loading ? "Refreshing…" : s.data?.some(w => elapsed(w, now)) ? "Pending" : "OK");
	const rows: string[] = [];
	if (state.offline) return { status, rows: ["No queries in offline mode. Use an online session."] };
	if (s.problem?.code === "login") rows.push("Add an account or reauthorize the current login in /gpt.");
	if (s.problem?.code === "unsupported") rows.push("Check the Pi store and built-in Codex provider.");
	if (!issue && s.data) for (const w of s.data) {
		const reset = w.resetAt === undefined ? "reset time unknown" : `${w.estimated ? "~" : ""}${exact(w.resetAt)} (reset)`;
		const value = elapsed(w, now) ? "Pending" : `${remaining(w, now)} left`;
		rows.push(`${label(w, s.data)} quota · ${value} · ${reset}`);
	}
	if (s.attempt) rows.push(`Last request · ${reasons[s.attempt.reason]} · ${exact(s.attempt.at)}`);
	if (s.checkedAt !== undefined) {
		const change = s.changed === undefined ? "" : s.changed ? " · changed" : " · unchanged";
		rows.push(`Last read · ${exact(s.checkedAt)}${change}`);
	}
	if (s.problem?.status) rows.push(`Response status · HTTP ${s.problem.status}`);
	if (s.next) rows.push(`Next ${reasons[s.next.reason]} · ${exact(nextAt(s))}`);
	else if (!s.loading) rows.push("Automatic refresh paused");
	const manual = manualAt(s);
	if (!s.loading && manual > now) rows.push(`Manual retry after · ${exact(manual)}`);
	return { status, rows };
}
