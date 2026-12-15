import {
	existsSync,
	lutimesSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sweepExpiredEvidence } from "../src/evidence-retention.js";

const DAY_MS = 86_400_000;
const NOW = Date.parse("2026-12-01T00:00:00.000Z");

let sandbox: string;
let repoRoot: string;
let evidenceRoot: string;

function age(path: string, days: number): void {
	const at = new Date(NOW - days * DAY_MS);
	utimesSync(path, at, at);
}

function evidenceFolder(relative: string, days: number, files: Record<string, number> = { "log.txt": days }): string {
	const dir = join(evidenceRoot, relative);
	mkdirSync(dir, { recursive: true });
	for (const [name, fileDays] of Object.entries(files)) {
		writeFileSync(join(dir, name), "evidence\n");
		age(join(dir, name), fileDays);
	}
	age(dir, days);
	return dir;
}

beforeEach(() => {
	sandbox = mkdtempSync(join(tmpdir(), "ulw-evidence-retention-"));
	repoRoot = join(sandbox, "repo");
	evidenceRoot = join(repoRoot, ".omo", "evidence");
	mkdirSync(evidenceRoot, { recursive: true });
	writeFileSync(join(evidenceRoot, ".gitignore"), "*\n");
});

afterEach(() => {
	rmSync(sandbox, { recursive: true, force: true });
});

describe("sweepExpiredEvidence", () => {
	it("removes a folder whose newest file is older than the retention period and reports it", () => {
		// given
		const old = evidenceFolder("20261001-old-change", 40);

		// when
		const result = sweepExpiredEvidence(repoRoot, { retentionDays: 30, now: NOW });

		// then
		expect(existsSync(old)).toBe(false);
		expect(result.removed).toEqual([".omo/evidence/20261001-old-change"]);
		expect(result.failed).toEqual([]);
		expect(existsSync(join(evidenceRoot, ".gitignore"))).toBe(true);
	});

	it("keeps a recent folder, and an old folder that still holds one recent file", () => {
		// given
		const recent = evidenceFolder("20261125-recent", 5);
		const mixed = evidenceFolder("20261001-mixed", 40, { "old.txt": 40, "nested-new.txt": 2 });

		// when
		const result = sweepExpiredEvidence(repoRoot, { retentionDays: 30, now: NOW });

		// then
		expect(existsSync(recent)).toBe(true);
		expect(existsSync(mixed)).toBe(true);
		expect(result.removed).toEqual([]);
	});

	it("ages each ulw-loop session folder on its own", () => {
		// given
		const stale = evidenceFolder("ulw/stale-session/G001/a1", 45);
		age(join(evidenceRoot, "ulw", "stale-session", "G001"), 45);
		age(join(evidenceRoot, "ulw", "stale-session"), 45);
		const live = evidenceFolder("ulw/live-session/G001/a1", 1);

		// when
		const result = sweepExpiredEvidence(repoRoot, { retentionDays: 30, now: NOW });

		// then
		expect(existsSync(join(evidenceRoot, "ulw", "stale-session"))).toBe(false);
		expect(existsSync(stale)).toBe(false);
		expect(existsSync(live)).toBe(true);
		expect(result.removed).toEqual([".omo/evidence/ulw/stale-session"]);
	});

	it("never follows or deletes through a symlink that points outside the evidence root", () => {
		// given
		const outside = join(sandbox, "outside");
		mkdirSync(outside);
		writeFileSync(join(outside, "precious.txt"), "keep me\n");
		age(join(outside, "precious.txt"), 400);
		age(outside, 400);
		const topLink = join(evidenceRoot, "linked-out");
		symlinkSync(outside, topLink, "dir");
		const holder = evidenceFolder("20260901-holder", 90);
		const innerLink = join(holder, "out");
		symlinkSync(outside, innerLink, "dir");
		const linkAt = new Date(NOW - 90 * DAY_MS);
		lutimesSync(innerLink, linkAt, linkAt);
		age(holder, 90);

		// when
		const result = sweepExpiredEvidence(repoRoot, { retentionDays: 30, now: NOW });

		// then
		expect(existsSync(join(outside, "precious.txt"))).toBe(true);
		expect(existsSync(topLink)).toBe(true);
		expect(existsSync(holder)).toBe(false);
		expect(result.removed).toEqual([".omo/evidence/20260901-holder"]);
	});

	it("leaves everything alone when .omo/evidence itself is a symlink", () => {
		// given
		const outside = join(sandbox, "elsewhere");
		mkdirSync(join(outside, "20260101-foreign"), { recursive: true });
		writeFileSync(join(outside, "20260101-foreign", "data.txt"), "x\n");
		age(join(outside, "20260101-foreign", "data.txt"), 300);
		age(join(outside, "20260101-foreign"), 300);
		rmSync(evidenceRoot, { recursive: true });
		symlinkSync(outside, evidenceRoot, "dir");

		// when
		const result = sweepExpiredEvidence(repoRoot, { retentionDays: 30, now: NOW });

		// then
		expect(existsSync(join(outside, "20260101-foreign", "data.txt"))).toBe(true);
		expect(result).toEqual({ removed: [], failed: [] });
	});

	it("keeps everything when retention is 0", () => {
		// given
		const ancient = evidenceFolder("20200101-ancient", 2000);

		// when
		const result = sweepExpiredEvidence(repoRoot, { retentionDays: 0, now: NOW });

		// then
		expect(existsSync(ancient)).toBe(true);
		expect(result).toEqual({ removed: [], failed: [] });
	});

	it("never sweeps the home directory, whose .omo is the OmO home rather than a project's", () => {
		// given
		const ancient = evidenceFolder("20200101-ancient", 2000);

		// when
		const result = sweepExpiredEvidence(repoRoot, { retentionDays: 30, now: NOW, homeDirs: [repoRoot] });

		// then
		expect(existsSync(ancient)).toBe(true);
		expect(result).toEqual({ removed: [], failed: [] });
	});

	it("recognizes the home directory through a symlinked path form", () => {
		// given
		const ancient = evidenceFolder("20200101-ancient", 2000);
		const linkedHome = join(sandbox, "linked-home");
		symlinkSync(repoRoot, linkedHome, "dir");

		// when
		const viaLink = sweepExpiredEvidence(linkedHome, { retentionDays: 30, now: NOW, homeDirs: [repoRoot] });
		const toLink = sweepExpiredEvidence(repoRoot, { retentionDays: 30, now: NOW, homeDirs: [linkedHome] });

		// then
		expect(existsSync(ancient)).toBe(true);
		expect(viaLink).toEqual({ removed: [], failed: [] });
		expect(toLink).toEqual({ removed: [], failed: [] });
	});

	it("never sweeps a directory that contains the home directory, such as the filesystem root", () => {
		// given
		const ancient = evidenceFolder("20200101-ancient", 2000);

		// when
		const result = sweepExpiredEvidence(repoRoot, {
			retentionDays: 30,
			now: NOW,
			homeDirs: [join(repoRoot, "users", "me")],
		});

		// then
		expect(existsSync(ancient)).toBe(true);
		expect(result).toEqual({ removed: [], failed: [] });
	});

	it("still sweeps a project that lives under the home directory", () => {
		// given
		const old = evidenceFolder("20261001-old-change", 40);

		// when
		const result = sweepExpiredEvidence(repoRoot, { retentionDays: 30, now: NOW, homeDirs: [sandbox] });

		// then
		expect(existsSync(old)).toBe(false);
		expect(result.removed).toEqual([".omo/evidence/20261001-old-change"]);
	});

	it("does nothing in a project without .omo/evidence", () => {
		// given
		rmSync(join(repoRoot, ".omo"), { recursive: true });

		// when / then
		expect(sweepExpiredEvidence(repoRoot, { retentionDays: 30, now: NOW })).toEqual({ removed: [], failed: [] });
	});
});
