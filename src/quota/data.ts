export interface QuotaWindow {
	slot: "primary" | "secondary";
	seconds: number;
	remaining: number;
	resetAt?: number;
	estimated?: boolean;
}

function record(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function percent(value: unknown): number | undefined {
	return typeof value === "number" && value >= 0 && value <= 100 ? value : undefined;
}

function windowFrom(value: unknown, slot: QuotaWindow["slot"], now: number): QuotaWindow | undefined {
	const window = record(value);
	const seconds = window.limit_window_seconds;
	const used = percent(window.used_percent);
	if (used === undefined || typeof seconds !== "number" || !Number.isSafeInteger(seconds) || seconds <= 0) return;
	const parsed: QuotaWindow = { slot, seconds, remaining: 100 - used };
	const absolute = window.reset_at;
	const delay = window.reset_after_seconds;
	// The absolute field is Unix seconds, not milliseconds. Keep it even when due.
	if (typeof absolute === "number" && Number.isSafeInteger(absolute) && absolute > 0 && absolute < 1e11 &&
		absolute * 1000 <= now + (seconds + 300) * 1000) {
		parsed.resetAt = absolute * 1000;
	} else if (typeof delay === "number" && Number.isSafeInteger(delay) && delay >= 0 && delay <= seconds) {
		const resetAt = now + delay * 1000;
		if (Number.isSafeInteger(now) && Math.abs(now) <= 8.64e15 && Number.isSafeInteger(resetAt) && Math.abs(resetAt) <= 8.64e15) {
			parsed.resetAt = resetAt;
			parsed.estimated = true;
		}
	}
	return parsed;
}

export function parseQuota(payload: unknown, now: number): QuotaWindow[] {
	const limit = record(record(payload).rate_limit);
	return [windowFrom(limit.primary_window, "primary", now), windowFrom(limit.secondary_window, "secondary", now)]
		.filter((w): w is QuotaWindow => w !== undefined)
		.sort((a, b) => a.seconds - b.seconds);
}
