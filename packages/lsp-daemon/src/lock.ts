import { randomUUID } from "node:crypto";
import { closeSync, linkSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeSync } from "node:fs";
import { dirname } from "node:path";

const STALE_LOCK_GRACE_MS = 5_000;
interface FileIdentity { dev: number; ino: number }
interface LockRecord { pid: number; nonce: string; createdAt: number }
interface LockSnapshot { identity: FileIdentity; content: string; record: LockRecord | null; mtimeMs: number }

export interface LockHandle { release(): void }
export interface LockDependencies { beforeWrite?: (lockPath: string) => void; now?: () => number }

export function isProcessAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try { process.kill(pid, 0); return true }
	catch (error) { if (error instanceof Error) return errorCode(error) === "EPERM"; throw error }
}

function readLockRecord(lockPath: string): LockRecord | null {
	try { return parseLockRecord(readFileSync(lockPath, "utf8")) } catch { return null }
}

export function readLockPid(lockPath: string): number | null {
	const record = readLockRecord(lockPath);
	if (record) return record.pid;
	try {
		const pid = Number.parseInt(readFileSync(lockPath, "utf8").trim(), 10);
		return Number.isInteger(pid) ? pid : null;
	} catch { return null }
}

export function tryAcquireLock(lockPath: string, ownerPid: number = process.pid, dependencies: LockDependencies = {}): LockHandle | null {
	mkdirSync(dirname(lockPath), { recursive: true });
	for (let attempt = 0; attempt < 2; attempt += 1) {
		const handle = writeLockFile(lockPath, ownerPid, dependencies);
		if (handle) return handle;
		if (!reapStaleLock(lockPath, dependencies)) return null;
	}
	return null;
}

function writeLockFile(lockPath: string, ownerPid: number, dependencies: LockDependencies): LockHandle | null {
	const nonce = randomUUID();
	const temporaryPath = lockPath + "." + process.pid + "." + nonce + ".tmp";
	const record: LockRecord = { pid: ownerPid, nonce, createdAt: (dependencies.now ?? Date.now)() };
	try {
		const fd = openSync(temporaryPath, "wx", 0o600);
		try { writeSync(fd, JSON.stringify(record) + "\n") } finally { closeSync(fd) }
		dependencies.beforeWrite?.(lockPath);
		linkSync(temporaryPath, lockPath);
		unlinkSync(temporaryPath);
		const snapshot = readLockSnapshot(lockPath);
		if (!snapshot || snapshot.record?.nonce !== nonce) { unlinkQuietly(lockPath); return null }
		return { release: () => releaseLock(lockPath, snapshot.identity, nonce) };
	} catch (error) {
		if (errorCode(error) === "EEXIST") return null;
		throw error;
	} finally { unlinkQuietly(temporaryPath) }
}

function reapStaleLock(lockPath: string, dependencies: LockDependencies): boolean {
	const snapshot = readLockSnapshot(lockPath);
	if (!snapshot) return true;
	if ((dependencies.now ?? Date.now)() - snapshot.mtimeMs < STALE_LOCK_GRACE_MS) return false;
	if (snapshot.record && isProcessAlive(snapshot.record.pid)) return false;
	return removeMatchingLock(lockPath, snapshot, undefined);
}

function releaseLock(lockPath: string, identity: FileIdentity, nonce: string): void {
	const snapshot = readLockSnapshot(lockPath);
	if (!snapshot || !sameIdentity(snapshot.identity, identity) || snapshot.record?.nonce !== nonce) return;
	removeMatchingLock(lockPath, snapshot, nonce);
}

function removeMatchingLock(lockPath: string, expected: LockSnapshot, nonce: string | undefined): boolean {
	const tombstone = lockPath + "." + process.pid + "." + randomUUID() + ".releasing";
	try { renameSync(lockPath, tombstone) }
	catch (error) { if (errorCode(error) === "ENOENT") return true; throw error }
	try {
		const current = readLockSnapshot(tombstone);
		const matches = current !== null && sameIdentity(current.identity, expected.identity) && current.content === expected.content && (nonce === undefined || current.record?.nonce === nonce);
		if (matches) { unlinkSync(tombstone); return true }
		if (!exists(lockPath)) restoreTombstone(tombstone, lockPath);
		else unlinkQuietly(tombstone);
		return false;
	} catch (error) { if (errorCode(error) === "ENOENT") return true; throw error }
}

function restoreTombstone(tombstone: string, lockPath: string): void {
	try { linkSync(tombstone, lockPath) } catch (error) { if (errorCode(error) !== "EEXIST") throw error }
	finally { unlinkQuietly(tombstone) }
}

function readLockSnapshot(lockPath: string): LockSnapshot | null {
	try {
		const stat = statSync(lockPath);
		const content = readFileSync(lockPath, "utf8");
		return { identity: { dev: stat.dev, ino: stat.ino }, content, record: parseLockRecord(content), mtimeMs: stat.mtimeMs };
	} catch { return null }
}

function parseLockRecord(content: string): LockRecord | null {
	try {
		const value: unknown = JSON.parse(content);
		if (!value || typeof value !== "object") return null;
		if (!isRecord(value)) return null;
		const record = value;
		if (typeof record.pid !== "number" || !Number.isInteger(record.pid) || typeof record.nonce !== "string" || typeof record.createdAt !== "number") return null;
		return { pid: record.pid, nonce: record.nonce, createdAt: record.createdAt };
	} catch { return null }
}

function isRecord(value: object): value is Record<string, unknown> { return Object.getPrototypeOf(value) === Object.prototype }
function sameIdentity(left: FileIdentity, right: FileIdentity): boolean { return left.dev === right.dev && left.ino === right.ino }
function exists(path: string): boolean { try { statSync(path); return true } catch { return false } }

export function unlinkQuietly(path: string): void {
	try { unlinkSync(path) } catch (error) { if (error instanceof Error) return; throw error }
}

function errorCode(error: unknown): string | undefined {
	if (!error || typeof error !== "object" || !("code" in error)) return undefined;
	const code = Reflect.get(error, "code");
	return typeof code === "string" ? code : undefined;
}
