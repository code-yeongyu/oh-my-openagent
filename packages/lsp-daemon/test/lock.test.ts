import { mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir, uptime } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { readLockPid, tryAcquireLock, unlinkQuietly } from "../src/lock.js";
import { isProcessAlive } from "../src/process-identity.js";

const tempDirectories: string[] = [];
const DEAD_PID = 2_000_000_000;

afterEach(() => {
	for (const directory of tempDirectories.splice(0)) {
		rmSync(directory, { recursive: true, force: true });
	}
});

function tempLockPath(): string {
	const dir = mkdtempSync(join(tmpdir(), "lsp-daemon-lock-"));
	tempDirectories.push(dir);
	return join(dir, "nested", "daemon.lock");
}

describe("daemon lock", () => {
	it("#given current process #when isProcessAlive #then true", () => {
		expect(isProcessAlive(process.pid)).toBe(true);
	});

	it("#given a dead pid #when isProcessAlive #then false", () => {
		expect(isProcessAlive(DEAD_PID)).toBe(false);
	});

	it("#given free path #when tryAcquireLock #then writes owner pid and holds lock", () => {
		const lockPath = tempLockPath();
		const handle = tryAcquireLock(lockPath);
		expect(handle).not.toBeNull();
		expect(readLockPid(lockPath)).toBe(process.pid);
		expect(tryAcquireLock(lockPath)).toBeNull();
		handle?.release();
		expect(tryAcquireLock(lockPath)).not.toBeNull();
	});

	it("#given a contender during publication #when tryAcquireLock #then only one owner acquires", () => {
		const lockPath = tempLockPath();
		let competitor: ReturnType<typeof tryAcquireLock> = null;
		const first = tryAcquireLock(lockPath, process.pid, {
			beforeWrite: () => {
				competitor = tryAcquireLock(lockPath, process.pid);
			},
		});

		expect(competitor).toBeNull();
		expect(first).not.toBeNull();
		first?.release();
	});

	it("#given a fresh unparseable lock #when tryAcquireLock #then it remains held during the grace period", () => {
		const lockPath = tempLockPath();
		mkdirSync(join(lockPath, ".."), { recursive: true });
		writeFileSync(lockPath, "partial");
		expect(tryAcquireLock(lockPath)).toBeNull();
		expect(statSync(lockPath).isFile()).toBe(true);
	});

	it("#given a replaced lock #when the old handle releases #then the replacement remains", () => {
		const lockPath = tempLockPath();
		const first = tryAcquireLock(lockPath);
		first?.release();
		const second = tryAcquireLock(lockPath);
		first?.release();
		expect(statSync(lockPath).isFile()).toBe(true);
		second?.release();
	});

	it("#given a new owner replaced the old path #when the old handle releases #then the new lock remains", () => {
		const lockPath = tempLockPath();
		const first = tryAcquireLock(lockPath);
		unlinkQuietly(lockPath);
		const second = tryAcquireLock(lockPath);
		first?.release();
		expect(statSync(lockPath).isFile()).toBe(true);
		second?.release();
	});

	it("#given a stale lock #when a contender arrives during reap #then the mutation guard prevents dual ownership", () => {
		const lockPath = tempLockPath();
		mkdirSync(join(lockPath, ".."), { recursive: true });
		writeFileSync(lockPath, `${DEAD_PID}\n`);
		const staleTime = new Date(Date.now() - 6_000);
		utimesSync(lockPath, staleTime, staleTime);
		let contender: ReturnType<typeof tryAcquireLock> = null;
		const owner = tryAcquireLock(lockPath, process.pid, {
			afterReapRename: () => {
				contender = tryAcquireLock(lockPath);
			},
		});

		expect(owner).not.toBeNull();
		expect(contender).toBeNull();
		owner?.release();
	});

	it("#given an atomic record owned by a dead pid #when tryAcquireLock #then reaps without grace delay", () => {
		const lockPath = tempLockPath();
		mkdirSync(join(lockPath, ".."), { recursive: true });
		writeFileSync(lockPath, JSON.stringify({ pid: DEAD_PID, nonce: "dead-owner", createdAt: Date.now() }));
		const handle = tryAcquireLock(lockPath);
		expect(handle).not.toBeNull();
		handle?.release();
	});

	it("#given a fresh legacy record owned by a dead pid #when tryAcquireLock #then reaps without grace delay", () => {
		const lockPath = tempLockPath();
		mkdirSync(join(lockPath, ".."), { recursive: true });
		writeFileSync(lockPath, `${DEAD_PID}\n`);
		const handle = tryAcquireLock(lockPath);
		expect(handle).not.toBeNull();
		handle?.release();
	});

	it("#given a stale lock owned by a dead pid #when tryAcquireLock #then reaps and acquires", () => {
		const lockPath = tempLockPath();
		const first = tryAcquireLock(lockPath, process.pid);
		first?.release();
		writeFileSync(lockPath, `${DEAD_PID}\n`);
		const staleTime = new Date(Date.now() - 6_000);
		utimesSync(lockPath, staleTime, staleTime);
		const handle = tryAcquireLock(lockPath);
		expect(handle).not.toBeNull();
		expect(readLockPid(lockPath)).toBe(process.pid);
	});

	// After a reboot or a container restart an unrelated program often wears the pid a crashed daemon wrote down.
	describe("#given a lock left behind whose pid now belongs to another live process", () => {
		const leave = (record: object): string => {
			const lockPath = tempLockPath();
			mkdirSync(join(lockPath, ".."), { recursive: true });
			writeFileSync(lockPath, `${JSON.stringify({ pid: process.pid, nonce: "gone", ...record })}\n`);
			return lockPath;
		};
		const WEEK_MS = 7 * 86_400_000;

		it.skipIf(process.platform === "win32")("#when it carries another start identity #then the lock is taken", () => {
			expect(tryAcquireLock(leave({ createdAt: Date.now(), identity: "linux:another-boot:1" }))).not.toBeNull();
		});

		it.skipIf(process.platform === "win32")("#when an older release wrote it before this boot #then the lock is taken", () => {
			const beforeBoot = Date.now() - uptime() * 1_000 - WEEK_MS;
			expect(tryAcquireLock(leave({ createdAt: beforeBoot }))).not.toBeNull();
		});

		it.skipIf(process.platform === "win32")("#when it is a bare pid from before this boot #then the lock is taken", () => {
			const lockPath = tempLockPath();
			mkdirSync(join(lockPath, ".."), { recursive: true });
			writeFileSync(lockPath, `${process.pid}\n`);
			const beforeBoot = new Date(Date.now() - uptime() * 1_000 - WEEK_MS);
			utimesSync(lockPath, beforeBoot, beforeBoot);
			expect(tryAcquireLock(lockPath)).not.toBeNull();
		});

		it.skipIf(process.platform === "win32")("#when only its mutation guard is left #then the lock is taken", () => {
			const lockPath = tempLockPath();
			mkdirSync(join(lockPath, ".."), { recursive: true });
			const guard = { pid: process.pid, nonce: "gone", createdAt: Date.now(), identity: "linux:another-boot:1" };
			writeFileSync(`${lockPath}.mutation`, `${JSON.stringify(guard)}\n`);
			expect(tryAcquireLock(lockPath)).not.toBeNull();
		});

		it("#when an older release wrote it since this boot #then the lock stays held", () => {
			expect(tryAcquireLock(leave({ createdAt: Date.now() }))).toBeNull();
		});
	});
});
