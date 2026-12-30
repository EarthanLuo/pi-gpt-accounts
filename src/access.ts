import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

export const CODEX = "openai-codex";
export const CODEX_BASE = "https://chatgpt.com/backend-api";
export type QuotaGuard = (accessTag?: string) => boolean;
const child = () => process.env.PI_SUBAGENT_CHILD === "1";
export const online = () => !child() && !/^(1|true|yes|on)$/i.test(process.env.PI_OFFLINE?.trim() ?? "");

export function interactive(ctx: ExtensionContext) {
	try { return !child() && ctx.mode === "tui" && ctx.hasUI; }
	catch { return false; }
}

export function permits(supported: () => boolean) {
	try { return supported() === true; }
	catch { return false; }
}
