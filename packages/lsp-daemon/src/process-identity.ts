import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { uptime } from "node:os";

/** What a lock or owner record says about the process that wrote it. */
export interface RecordedProcess {
	readonly pid: number;
	/** `readProcessIdentity` of that process; absent in records older releases wrote and where the platform cannot say. */
	readonly identity?: string | undefined;
	readonly createdAt: number;
}

export function isProcessAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return error instanceof Error && "code" in error && error.code === "EPERM";
	}
}

/**
 * What tells a process from a later one that wears its pid, or null when the platform cannot say. Neither form moves
 * with the wall clock: Linux counts start ticks within one boot, and macOS keeps the start time it stamped at the fork.
 * `memory-core/src/locks/process-identity.ts` answers the same question asynchronously and for more platforms; the lock
 * here is taken synchronously, and this package does not depend on memory-core.
 */
export function readProcessIdentity(pid: number): string | null {
	if (process.platform === "linux") {
		try {
			const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
			const startTicks = stat
				.slice(stat.lastIndexOf(")") + 2)
				.split(" ")
				.at(19);
			const boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
			return startTicks === undefined ? null : `linux:${boot}:${startTicks}`;
		} catch {
			return null;
		}
	}
	if (process.platform !== "darwin") return null;
	const env = { ...process.env, TZ: "UTC", LC_ALL: "C", LANG: "C" };
	const ps = spawnSync("/bin/ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", env, timeout: 2_000 });
	const started = ps.status === 0 ? ps.stdout.trim().replace(/\s+/g, " ") : "";
	return started === "" ? null : `darwin:${started}`;
}

let ownIdentity: string | null | undefined;

/** The identity field of a record this process writes for `pid`; its own is read once. */
export function identityField(pid: number): { readonly identity?: string } {
	if (pid === process.pid && ownIdentity === undefined) ownIdentity = readProcessIdentity(pid);
	const identity = pid === process.pid ? (ownIdentity ?? null) : readProcessIdentity(pid);
	return identity === null ? {} : { identity };
}

/**
 * Whether the process that wrote the record still runs. A live pid alone does not prove it: after a reboot or a
 * container restart an unrelated program often wears it, for as long as that program lives. A record without an
 * identity is judged by its age, since nothing written before this boot has a live writer. Where the platform cannot
 * name a start, the pid alone decides.
 */
export function isRecordedProcessAlive(recorded: RecordedProcess): boolean {
	if (!isProcessAlive(recorded.pid)) return false;
	const current = readProcessIdentity(recorded.pid);
	if (current === null) return true;
	// A date that does not parse compares as false, so such a record keeps its owner.
	if (recorded.identity === undefined) return !(recorded.createdAt < Date.now() - uptime() * 1_000);
	return current === recorded.identity;
}
