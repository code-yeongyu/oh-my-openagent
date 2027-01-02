import { randomUUID } from "node:crypto";
import {
	closeSync,
	linkSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	statSync,
	unlinkSync,
	writeSync,
} from "node:fs";
import { dirname } from "node:path";

import { identityField, isRecordedProcessAlive, type RecordedProcess } from "./process-identity.js";

const STALE_LOCK_GRACE_MS = 5_000;
interface FileIdentity {
	dev: number;
	ino: number;
}
interface LockRecord extends RecordedProcess {
	nonce: string;
}
interface LockSnapshot {
	identity: FileIdentity;
	content: string;
	record: LockRecord | null;
	pid: number | null;
	mtimeMs: number;
}
interface MutationGuard {
	release(): void;
}

export interface LockHandle {
	release(): void;
}
export interface LockDependencies {
	beforeWrite?: (lockPath: string) => void;
	afterReapRename?: (lockPath: string) => void;
	now?: () => number;
}

function readLockRecord(lockPath: string): LockRecord | null {
	try {
		return parseLockRecord(readFileSync(lockPath, "utf8"));
	} catch {
		return null;
	}
}

export function readLockPid(lockPath: string): number | null {
	const record = readLockRecord(lockPath);
	if (record) return record.pid;
	try {
		const pid = Number.parseInt(readFileSync(lockPath, "utf8").trim(), 10);
		return Number.isInteger(pid) ? pid : null;
	} catch {
		return null;
	}
}

export function tryAcquireLock(
	lockPath: string,
	ownerPid: number = process.pid,
	dependencies: LockDependencies = {},
): LockHandle | null {
	mkdirSync(dirname(lockPath), { recursive: true });
	const guard = acquireMutationGuard(lockPath, dependencies);
	if (!guard) return null;
	try {
		for (let attempt = 0; attempt < 2; attempt += 1) {
			const handle = writeLockFile(lockPath, ownerPid, dependencies);
			if (handle) return handle;
			if (!reapStaleLock(lockPath, dependencies)) return null;
		}
		return null;
	} finally {
		guard.release();
	}
}

function acquireMutationGuard(lockPath: string, dependencies: LockDependencies): MutationGuard | null {
	const guardPath = lockPath + ".mutation";
	for (let attempt = 0; attempt < 2; attempt += 1) {
		const record: LockRecord = {
			pid: process.pid,
			nonce: randomUUID(),
			createdAt: (dependencies.now ?? Date.now)(),
			...identityField(process.pid),
		};
		try {
			const fd = openSync(guardPath, "wx", 0o600);
			try {
				writeSync(fd, JSON.stringify(record) + "\n");
			} finally {
				closeSync(fd);
			}
			return { release: () => unlinkQuietly(guardPath) };
		} catch (error) {
			if (errorCode(error) !== "EEXIST") throw error;
			const snapshot = readLockSnapshot(guardPath);
			if (!snapshot) return null;
			if (snapshot.pid === null && (dependencies.now ?? Date.now)() - snapshot.mtimeMs < STALE_LOCK_GRACE_MS)
				return null;
			if (isOwnerAlive(snapshot)) return null;
			if (!removePathMatching(guardPath, snapshot, undefined)) return null;
		}
	}
	return null;
}

function writeLockFile(lockPath: string, ownerPid: number, dependencies: LockDependencies): LockHandle | null {
	const nonce = randomUUID();
	const temporaryPath = lockPath + "." + process.pid + "." + nonce + ".tmp";
	const record: LockRecord = {
		pid: ownerPid,
		nonce,
		createdAt: (dependencies.now ?? Date.now)(),
		...identityField(ownerPid),
	};
	try {
		const fd = openSync(temporaryPath, "wx", 0o600);
		try {
			writeSync(fd, JSON.stringify(record) + "\n");
		} finally {
			closeSync(fd);
		}
		dependencies.beforeWrite?.(lockPath);
		linkSync(temporaryPath, lockPath);
		unlinkSync(temporaryPath);
		const snapshot = readLockSnapshot(lockPath);
		if (!snapshot || snapshot.record?.nonce !== nonce) {
			unlinkQuietly(lockPath);
			return null;
		}
		return { release: () => releaseLock(lockPath, snapshot.identity, nonce, dependencies) };
	} catch (error) {
		if (errorCode(error) === "EEXIST") return null;
		throw error;
	} finally {
		unlinkQuietly(temporaryPath);
	}
}

function reapStaleLock(lockPath: string, dependencies: LockDependencies): boolean {
	const snapshot = readLockSnapshot(lockPath);
	if (!snapshot) return true;
	if (snapshot.pid === null && (dependencies.now ?? Date.now)() - snapshot.mtimeMs < STALE_LOCK_GRACE_MS) return false;
	if (isOwnerAlive(snapshot)) return false;
	return removePathMatching(lockPath, snapshot, undefined, dependencies.afterReapRename);
}

/** A bare-pid lock of an old release has only its file time to judge the writer by. */
function isOwnerAlive(snapshot: LockSnapshot): boolean {
	if (snapshot.record) return isRecordedProcessAlive(snapshot.record);
	return snapshot.pid !== null && isRecordedProcessAlive({ pid: snapshot.pid, createdAt: snapshot.mtimeMs });
}

function releaseLock(lockPath: string, identity: FileIdentity, nonce: string, dependencies: LockDependencies): void {
	const guard = acquireMutationGuard(lockPath, dependencies);
	if (!guard) return;
	try {
		const snapshot = readLockSnapshot(lockPath);
		if (!snapshot || !sameIdentity(snapshot.identity, identity) || snapshot.record?.nonce !== nonce) return;
		removePathMatching(lockPath, snapshot, nonce);
	} finally {
		guard.release();
	}
}

function removePathMatching(
	path: string,
	expected: LockSnapshot,
	nonce: string | undefined,
	afterRename?: (path: string) => void,
): boolean {
	const tombstone = path + "." + process.pid + "." + randomUUID() + ".releasing";
	try {
		renameSync(path, tombstone);
	} catch (error) {
		if (errorCode(error) === "ENOENT") return true;
		throw error;
	}
	afterRename?.(path);
	try {
		const current = readLockSnapshot(tombstone);
		const matches =
			current !== null &&
			sameIdentity(current.identity, expected.identity) &&
			current.content === expected.content &&
			(nonce === undefined || current.record?.nonce === nonce);
		if (matches) {
			unlinkSync(tombstone);
			return true;
		}
		if (!exists(path)) restoreTombstone(tombstone, path);
		else unlinkQuietly(tombstone);
		return false;
	} catch (error) {
		if (errorCode(error) === "ENOENT") return true;
		throw error;
	}
}

function restoreTombstone(tombstone: string, path: string): void {
	try {
		linkSync(tombstone, path);
	} catch (error) {
		if (errorCode(error) !== "EEXIST") throw error;
	} finally {
		unlinkQuietly(tombstone);
	}
}

function readLockSnapshot(lockPath: string): LockSnapshot | null {
	try {
		const stat = statSync(lockPath);
		const content = readFileSync(lockPath, "utf8");
		const record = parseLockRecord(content);
		return {
			identity: { dev: stat.dev, ino: stat.ino },
			content,
			record,
			pid: record?.pid ?? parseLegacyPid(content),
			mtimeMs: stat.mtimeMs,
		};
	} catch {
		return null;
	}
}

function parseLockRecord(content: string): LockRecord | null {
	try {
		const value: unknown = JSON.parse(content);
		if (!value || typeof value !== "object" || !isRecord(value)) return null;
		if (
			typeof value["pid"] !== "number" ||
			!Number.isInteger(value["pid"]) ||
			typeof value["nonce"] !== "string" ||
			typeof value["createdAt"] !== "number"
		)
			return null;
		return {
			pid: value["pid"],
			nonce: value["nonce"],
			createdAt: value["createdAt"],
			...(typeof value["identity"] === "string" ? { identity: value["identity"] } : {}),
		};
	} catch {
		return null;
	}
}

function parseLegacyPid(content: string): number | null {
	const pid = Number.parseInt(content.trim(), 10);
	return Number.isInteger(pid) ? pid : null;
}

function isRecord(value: object): value is Record<string, unknown> {
	return Object.getPrototypeOf(value) === Object.prototype;
}
function sameIdentity(left: FileIdentity, right: FileIdentity): boolean {
	return left.dev === right.dev && left.ino === right.ino;
}
function exists(path: string): boolean {
	try {
		statSync(path);
		return true;
	} catch {
		return false;
	}
}

export function unlinkQuietly(path: string): void {
	try {
		unlinkSync(path);
	} catch (error) {
		if (error instanceof Error) return;
		throw error;
	}
}

function errorCode(error: unknown): string | undefined {
	if (!error || typeof error !== "object" || !("code" in error)) return undefined;
	const code = Reflect.get(error, "code");
	return typeof code === "string" ? code : undefined;
}
