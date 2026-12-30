// Only metadata enters the planner. None of these records go into Pi history or the event bus.
export class AccountError extends Error {}
export interface Profile {
	readonly id: string; // Legacy workspace slot key
	readonly member: string; // Opaque, in-memory comparison tags
	readonly revision: string;
	readonly name: string;
	readonly status: "fresh" | "expiring" | "expired";
}
export interface Accounts { readonly active?: Profile; readonly profiles: readonly Profile[] }

export type Action =
	| { kind: "add"; profile: Profile }
	| { kind: "rename"; target: Profile; name: string }
	| { kind: "login"; target: Profile; profile: Profile }
	| { kind: "remove"; target: Profile }
	| { kind: "switch"; target: Profile };

export function unique(profiles: readonly Profile[], name: string) {
	if (!/^[\p{L}\p{N}][\p{L}\p{N}_-]{0,23}$/u.test(name) || /^(add|login|rename|remove)$/i.test(name)) {
		throw new AccountError("别名限 1–24 个字母、汉字、数字、- 或 _，不能以符号开头或使用旧命令名。");
	}
	if (profiles.some(p => p.name.toLowerCase() === name.toLowerCase())) throw new AccountError("别名已存在，请换一个。");
}

export function sameAccount(a?: Profile, b?: Profile) {
	return a?.id === b?.id && a?.member === b?.member;
}

export function stale(): never {
	throw new AccountError("账号或授权已变化，请重新打开 /gpt 核对。");
}

// Re-run the user's intent against a fresh snapshot. No credentials, clocks, callbacks or writes.
export function plan(state: Accounts, action: Action, menu: Accounts = state) {
	const { profiles } = state;
	// A serialized copy does not preserve object references between active and profiles.
	const active = profiles.find(p => sameAccount(p, state.active));
	if (state.active && !active) stale();
	if (action.kind === "add") {
		if (!sameAccount(active, menu.active)) stale();
		const { profile } = action;
		unique(profiles, profile.name);
		if (profiles.some(p => p.id === profile.id)) throw new AccountError("该工作区已保存。请选择已有账号重新授权，或登录另一工作区。");
		return { active: active ?? profile, profiles: [...profiles, profile], refresh: false };
	}
	const target = profiles.find(p => p.id === action.target.id);
	if (!target || !sameAccount(target, action.target) || target.name !== action.target.name) stale();
	const current = target === active;
	if (action.kind === "switch") {
		if (current) return { active, profiles, refresh: false };
		if (!sameAccount(active, menu.active) || active?.name !== menu.active?.name) stale();
		if (target.status !== "fresh" && action.target.status === "fresh") {
			throw new AccountError("目标账号现在需要联网续期。请重新打开 /gpt 确认，尚未切换。");
		}
		return { active: target, profiles, refresh: target.status !== "fresh" };
	}
	if (current !== sameAccount(menu.active, action.target)) stale();
	if (action.kind === "rename") {
		unique(profiles.filter(p => p !== target), action.name);
		const renamed = { ...target, name: action.name };
		return { active: current ? renamed : active, profiles: profiles.map(p => p === target ? renamed : p), refresh: false };
	}
	if (target.revision !== action.target.revision) stale();
	if (action.kind === "remove") {
		if (current) throw new AccountError("不能移除当前账号，请先切换。");
		return { active, profiles: profiles.filter(p => p !== target), refresh: false };
	}
	if (!sameAccount(target, action.profile)) throw new AccountError("登录的不是原用户和工作区，未替换原授权。");
	return { active: current ? action.profile : active, profiles: profiles.map(p => p === target ? action.profile : p), refresh: false };
}
