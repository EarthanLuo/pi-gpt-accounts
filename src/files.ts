import { randomUUID } from "node:crypto";
import fs, { closeSync, fsyncSync, lstatSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import lockfile from "proper-lockfile";
import { AccountError, type Action, stale } from "./domain.ts";
import { checkPermissions } from "./permissions.ts";

const MAX_BYTES = 8_388_608;
export type Json = Record<string, unknown>;
export function object(value: unknown): value is Json {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

function revision(path: string) {
	const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
	if (!stat) return undefined;
	if (!stat.isFile() || stat.nlink !== 1n || (process.getuid && stat.uid !== BigInt(process.getuid()))) {
		throw new AccountError("Linked or other-user-managed account files are not supported.");
	}
	if (!(stat.mode & 0o200n)) throw new AccountError("The account file is read-only. Stopped.");
	if (stat.size > MAX_BYTES) throw new AccountError("The account file is too large. Stopped.");
	return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

// JSON.parse normally discards duplicate keys. Each object member contributes one colon
// outside string literals; a mismatch after parsing means reserialization would lose data.
function parse(text: string): Json {
	let members = 0;
	const data: unknown = JSON.parse(text.replace(/^\uFEFF/, ""), (_, value: unknown) => {
		if (object(value)) members += Object.keys(value).length;
		if (typeof value === "number" && (!Number.isFinite(value) || Math.abs(value) > Number.MAX_SAFE_INTEGER)) throw new Error();
		return value;
	});
	let quoted = false;
	for (let i = 0; i < text.length; i++) {
		if (quoted && text[i] === "\\") i++;
		else if (text[i] === '"') quoted = !quoted;
		else if (!quoted && text[i] === ":") members--;
	}
	if (!object(data) || members !== 0) throw new Error();
	return data;
}

function read(path: string, optional: boolean) {
	try {
		const stamp = revision(path);
		if (!stamp) {
			if (optional) return { stamp, data: {} as Json };
			throw new AccountError("Pi authorization file not found. Restart standard Pi and try again.");
		}
		const data = parse(new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(path)));
		if (revision(path) !== stamp) stale();
		return { stamp, data };
	} catch (error) {
		if (error instanceof AccountError) throw error;
		throw new AccountError(optional ? "Cannot read gpt-accounts.json. Check the alias file." : "Cannot read auth.json. Check the Pi authorization file.");
	}
}

// Reserve an empty staging file before a potentially single-use token rotation.
// Its actual Windows ACL is checked before any bytes are written.
function stage(path: string, before: ReturnType<typeof read>) {
	const tmp = `${path}.${randomUUID()}.tmp`;
	let fd: number | undefined;
	try { fd = openSync(tmp, "wx", 0o600); }
	catch { throw new AccountError("Cannot prepare the save file. Check directory permissions and free space."); }
	let committed = false;
	return {
		name: basename(tmp),
		replace(data: Json, check: () => void) {
			let text = JSON.stringify(data, null, 2);
			if (Buffer.byteLength(text) > MAX_BYTES) text = JSON.stringify(data);
			if (Buffer.byteLength(text) > MAX_BYTES || fd === undefined) throw new AccountError("The account file is too large. Stopped.");
			writeFileSync(fd, text);
			fsyncSync(fd);
			closeSync(fd);
			fd = undefined;
			check();
			if (revision(path) !== before.stamp) stale();
			renameSync(tmp, path);
			committed = true;
		},
		dispose() {
			if (committed) return;
			try { if (fd !== undefined) closeSync(fd); } catch { /* Best effort. */ }
			try { unlinkSync(tmp); } catch { /* Only our uncommitted staging file. */ }
		},
	};
}

// Match Pi 1.12's resolved auth.json lock. Heartbeat faster than the synchronous
// reader's 10 s stale threshold. Only lock acquisition is retried, never a write.
async function acquire(path: string, signal?: AbortSignal) {
	const deadline = Date.now() + 30_000;
	let lost = false;
	const directory = `${realpathSync(path)}.lock`;
	function identity() {
		try {
			const s = lstatSync(directory, { bigint: true });
			if (s.isDirectory()) return `${s.dev}:${s.ino}:${s.birthtimeNs}`;
		} catch { /* Missing lock is not ours. */ }
	}
	let lease: string | undefined;
	const owned = () => !lost && lease !== undefined && identity() === lease;
	// The heartbeat can lag a stolen lease. Guard both regular release and the
	// library's synchronous process-exit cleanup against removing a successor.
	const guarded = Object.create(fs);
	guarded.rmdir = (target: string, done: fs.NoParamCallback) => {
		// Do not reclaim a stale lock based on an earlier stat: a successor may already own it.
		if (lease === undefined) return done(Object.assign(new Error(), { code: "ESTALE" }));
		if (!owned()) return done(null);
		fs.rmdir(target, done);
	};
	guarded.rmdirSync = (target: string) => { if (owned()) fs.rmdirSync(target); };
	for (let delay = 25; ; delay = Math.min(delay * 2, 500)) {
		signal?.throwIfAborted();
		try {
			const release = await lockfile.lock(path, { fs: guarded, stale: 30_000, update: 3000, onCompromised: () => { lost = true; } });
			lease = identity() ?? "lost";
			return { release, check: () => { if (!owned()) stale(); } };
		} catch (e) {
			const code = (e as NodeJS.ErrnoException).code;
			if ((code !== "ELOCKED" && !(code === "EPERM" && process.platform === "win32")) || Date.now() >= deadline) {
				throw new AccountError("Cannot lock the Pi authorization file. Check permissions or wait for other windows to finish.");
			}
			await sleep(delay, undefined, { signal });
		}
	}
}

export function accountFiles(dir: string) {
	const authPath = join(dir, "auth.json");
	const labelsPath = join(dir, "gpt-accounts.json");
	const readBoth = () => ({ auth: read(authPath, false), labels: read(labelsPath, true) });
	return {
		paths: [authPath, labelsPath],
		read: readBoth,
		async update<T>(kind: Action["kind"], change: (auth: Json, labels: Json, labelsCurrent: () => boolean) => Promise<{
			auth?: Json; labels?: Json; result: T; rotated?: boolean; preserveRotation?: boolean;
		}>, signal?: AbortSignal): Promise<T> {
			if (!revision(authPath)) throw new AccountError("Pi authorization file not found. Restart standard Pi and try again.");
			const lock = await acquire(authPath, signal);
			let authStage: ReturnType<typeof stage> | undefined;
			let labelStage: ReturnType<typeof stage> | undefined;
			try {
				signal?.throwIfAborted();
				const { auth, labels } = readBoth();
				const labelsCurrent = () => {
					try { return revision(labelsPath) === labels.stamp; } catch { return false; }
				};
				const checkAuth = () => {
					lock.check();
					if (revision(authPath) !== auth.stamp) stale();
				};
				const checkBoth = () => { checkAuth(); if (!labelsCurrent()) stale(); };
				if (kind === "switch" && Buffer.byteLength(JSON.stringify(auth.data)) > MAX_BYTES - 65_536) {
					throw new AccountError("The authorization file has no room for renewal. Stopped.");
				}
				if (kind !== "rename") authStage = stage(authPath, auth);
				if (kind === "rename" || kind === "add" || kind === "remove") labelStage = stage(labelsPath, labels);
				await checkPermissions(dir, [authStage, labelStage].flatMap(s => s ? [s.name] : []), signal);
				signal?.throwIfAborted();
				checkBoth();
				const next = await change(auth.data, labels.data, labelsCurrent);
				const check = next.preserveRotation ? checkAuth : checkBoth;
				try {
					if (!next.rotated) signal?.throwIfAborted();
					check();
					// Add labels first: a crash may leave an unused alias, never a half-swapped credential.
					if (kind === "add" && next.labels) labelStage!.replace(next.labels, check);
					if (next.auth) authStage!.replace(next.auth, kind === "add" ? checkAuth : check);
					if (next.labels && kind !== "add") {
						try { labelStage!.replace(next.labels, next.auth ? lock.check : check); }
						catch (error) {
							if (next.auth) throw new AccountError("The backup authorization was removed, but its alias was not cleaned up. Check with /gpt and do not repeat the removal.");
							throw error;
						}
					}
				} catch (error) {
					if (next.rotated) throw new AccountError("The renewal returned, but the new authorization could not be saved. Check with /gpt and reauthorize; do not repeat the switch.");
					if (error instanceof AccountError) throw error;
					throw new AccountError("Save failed; authorization was not replaced. An unused alias may remain. Check file permissions and free space.");
				}
				return next.result;
			} finally {
				authStage?.dispose();
				labelStage?.dispose();
				try { await lock.release(); } catch { /* Unlock failure cannot roll back a committed rename. */ }
			}
		},
	};
}
