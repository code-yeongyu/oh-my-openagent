import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execPath } from "node:process";
import { afterEach, describe, expect, it } from "vitest";

const DAY_MS = 86_400_000;
const cleanupRoots: string[] = [];

afterEach(() => {
	for (const root of cleanupRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function workspace(): { home: string; cwd: string } {
	const root = mkdtempSync(join(tmpdir(), "ulw-evidence-hook-"));
	cleanupRoots.push(root);
	const home = join(root, "home");
	const cwd = join(root, "project");
	mkdirSync(home);
	mkdirSync(join(cwd, ".omo", "evidence"), { recursive: true });
	return { home, cwd };
}

function evidenceFolder(cwd: string, name: string, ageDays: number): string {
	const dir = join(cwd, ".omo", "evidence", name);
	mkdirSync(dir);
	const at = new Date(Date.now() - ageDays * DAY_MS);
	writeFileSync(join(dir, "capture.txt"), "x\n");
	utimesSync(join(dir, "capture.txt"), at, at);
	utimesSync(dir, at, at);
	return dir;
}

function runSessionStart(home: string, cwd: string): { status: number | null; stderr: string } {
	const result = spawnSync(execPath, [new URL("../dist/cli.js", import.meta.url).pathname, "hook", "session-start"], {
		input: JSON.stringify({ hook_event_name: "SessionStart", session_id: "s1", cwd, source: "startup" }),
		encoding: "utf8",
		env: { PATH: process.env["PATH"] ?? "", HOME: home, USERPROFILE: home },
	});
	if (result.error !== undefined) throw result.error;
	return { status: result.status, stderr: result.stderr };
}

describe("ulw-execute continuation SessionStart evidence retention", () => {
	it("#given the default retention #when a session starts #then expired evidence is removed and logged, recent kept", () => {
		// given
		const { home, cwd } = workspace();
		const expired = evidenceFolder(cwd, "20250101-expired", 400);
		const recent = evidenceFolder(cwd, "recent", 1);

		// when
		const result = runSessionStart(home, cwd);

		// then
		expect(result.status).toBe(0);
		expect(existsSync(expired)).toBe(false);
		expect(existsSync(recent)).toBe(true);
		expect(result.stderr).toContain(".omo/evidence/20250101-expired");
	});

	it("#given evidence.retention_days 0 in the project config #when a session starts #then nothing is removed", () => {
		// given
		const { home, cwd } = workspace();
		writeFileSync(join(cwd, ".omo", "omo.jsonc"), JSON.stringify({ evidence: { retention_days: 0 } }));
		const expired = evidenceFolder(cwd, "20250101-expired", 400);

		// when
		const result = runSessionStart(home, cwd);

		// then
		expect(result.status).toBe(0);
		expect(existsSync(expired)).toBe(true);
		expect(result.stderr).toBe("");
	});

	it.each([
		["cannot be parsed", `{"evidence":{"retention_days":0},"task":`],
		["holds an invalid retention value", JSON.stringify({ evidence: { retention_days: -1 } })],
	])(
		"#given a project config that %s #when a session starts #then nothing is removed and the skip is reported",
		(_case, text) => {
			// given
			const { home, cwd } = workspace();
			writeFileSync(join(cwd, ".omo", "omo.jsonc"), text);
			const expired = evidenceFolder(cwd, "20250101-expired", 400);

			// when
			const result = runSessionStart(home, cwd);

			// then
			expect(result.status).toBe(0);
			expect(existsSync(expired)).toBe(true);
			expect(result.stderr).toContain("evidence retention skipped");
			expect(result.stderr).toContain(join(cwd, ".omo", "omo.jsonc"));
		},
	);

	it("#given a user config that cannot be read #when a session starts #then nothing is removed and the skip is reported", () => {
		// given
		const { home, cwd } = workspace();
		mkdirSync(join(home, ".omo", "omo.jsonc"), { recursive: true });
		const expired = evidenceFolder(cwd, "20250101-expired", 400);

		// when
		const result = runSessionStart(home, cwd);

		// then
		expect(result.status).toBe(0);
		expect(existsSync(expired)).toBe(true);
		expect(result.stderr).toContain("evidence retention skipped");
	});

	it("#given a session started in the home directory #when it starts #then the home .omo/evidence is left untouched", () => {
		// given
		const { home } = workspace();
		mkdirSync(join(home, ".omo", "evidence"), { recursive: true });
		const expired = evidenceFolder(home, "20250101-expired", 400);

		// when
		const result = runSessionStart(home, home);

		// then
		expect(result.status).toBe(0);
		expect(existsSync(expired)).toBe(true);
		expect(result.stderr).toBe("");
	});
});
