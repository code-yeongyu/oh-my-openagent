/// <reference types="bun-types" />

import { describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { collectHits, fingerprintSource, isExcluded } from "./agent-command-string-scan"

describe("agent command string scan", () => {
  describe("#given a tracked file whose lines shift", () => {
    const source = ["# title", "", "run `omo doctor` to diagnose", ""].join("\n")
    const shifted = [
      "# title",
      "",
      "new paragraph inserted by a docs or release commit",
      "",
      "run `omo doctor` to diagnose",
      "",
    ].join("\n")

    test("#when a release version stamp or doc edit inserts lines above the hit #then the fingerprint is unchanged", () => {
      expect(fingerprintSource("AGENTS.md", shifted)).toEqual(fingerprintSource("AGENTS.md", source))
    })
  })

  describe("#given repeated occurrences in one file", () => {
    test("#when a new occurrence of an already-allowlisted command appears #then the fingerprint changes", () => {
      const before = fingerprintSource("script/x.test.ts", "omo install\nomo install\n")
      const after = fingerprintSource("script/x.test.ts", "omo install\nomo install\nomo install\n")
      expect(before).toEqual(["script/x.test.ts: omo install x2"])
      expect(after).not.toEqual(before)
    })
  })

  describe("#given a legacy agent command in a brand new file", () => {
    test("#when the file is scanned #then the hit is reported for that path", () => {
      expect(fingerprintSource("packages/new/thing.ts", "spawn omo ulw-loop now\n")).toEqual([
        "packages/new/thing.ts: omo ulw-loop",
      ])
    })

    test("#given an untracked generated runtime #when scanning the shipped artifact #then its legacy command is seen", () => {
      const root = mkdtempSync(join(tmpdir(), "agent-command-scan-"))
      try {
        const directory = "packages/omo-senpi/plugin/extensions"
        const bundle = `${directory}/omo.js`
        mkdirSync(join(root, directory), { recursive: true })
        writeFileSync(join(root, bundle), 'export const command = "omo doctor"\n')
        writeFileSync(join(root, directory, "..", "ignored.js"), 'export const command = "omo run"\n')
        expect(Bun.spawnSync(["git", "init", "-q"], { cwd: root }).exitCode).toBe(0)

        expect(collectHits(root)).toEqual([`${bundle}: omo doctor`])
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    })
  })

  describe("#given a release tree where the stamp folds changes/unreleased fragments into CHANGELOG.md", () => {
    test("#when a tracked fragment names a legacy command #then the scan reports no hit for it, like CHANGELOG.md", () => {
      const root = mkdtempSync(join(tmpdir(), "agent-command-scan-"))
      try {
        mkdirSync(join(root, "changes/unreleased"), { recursive: true })
        writeFileSync(join(root, "changes/unreleased/11370.md"), "- `omo run` now uses a per-run password\n")
        writeFileSync(join(root, "guide.md"), "run `omo doctor`\n")
        for (const args of [
          ["init", "-q"],
          ["add", "."],
        ]) {
          expect(Bun.spawnSync(["git", ...args], { cwd: root }).exitCode).toBe(0)
        }
        expect(isExcluded("changes/unreleased/11370.md")).toBe(true)
        expect(collectHits(root)).toEqual(["guide.md: omo doctor"])
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    })

    test("#when a generated declaration tree mirrors a source comment naming a legacy command #then only the source counts (#13413)", () => {
      const root = mkdtempSync(join(tmpdir(), "agent-command-scan-"))
      try {
        const mirror = "packages/omo-native/bin/lib/remote-sdk-types/omo-senpi/src/remote"
        mkdirSync(join(root, mirror), { recursive: true })
        mkdirSync(join(root, "packages/omo-senpi/src/remote"), { recursive: true })
        writeFileSync(join(root, "packages/omo-senpi/src/remote/factories.ts"), "// like `omo version`\n")
        writeFileSync(join(root, mirror, "factories.d.ts"), "// like `omo version`\n")
        for (const args of [
          ["init", "-q"],
          ["add", "."],
        ]) {
          expect(Bun.spawnSync(["git", ...args], { cwd: root }).exitCode).toBe(0)
        }
        expect(collectHits(root)).toEqual(["packages/omo-senpi/src/remote/factories.ts: omo version"])
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    })

    test("#when the fold moves a fragment naming a legacy command into a root or package changes.md #then the hits are unchanged (#12609)", () => {
      const root = mkdtempSync(join(tmpdir(), "agent-command-scan-"))
      const git = (...args: string[]) => expect(Bun.spawnSync(["git", ...args], { cwd: root }).exitCode).toBe(0)
      try {
        // given: a tracked fragment and the logs it folds into
        mkdirSync(join(root, "changes/unreleased"), { recursive: true })
        mkdirSync(join(root, "packages/omo-native"), { recursive: true })
        const entry = "## 2026-11-06 - Doctor names the wrapper\n\n`omo doctor` now reports it.\n"
        writeFileSync(
          join(root, "changes/unreleased/12534.md"),
          `${entry}<!-- changes-log: packages/omo-native/changes.md -->\n`,
        )
        writeFileSync(join(root, "changes.md"), "")
        writeFileSync(join(root, "packages/omo-native/changes.md"), "")
        writeFileSync(join(root, "guide.md"), "run `omo doctor`\n")
        git("init", "-q")
        git("add", ".")
        const before = collectHits(root)

        // when: the release stamp prepends the entry to both logs and deletes the fragment
        writeFileSync(join(root, "changes.md"), entry)
        writeFileSync(join(root, "packages/omo-native/changes.md"), entry)
        rmSync(join(root, "changes/unreleased/12534.md"))
        git("add", "-A")

        // then
        expect(collectHits(root)).toEqual(before)
        expect(before).toEqual(["guide.md: omo doctor"])
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    })
  })

  describe("#given the omo-sdk build's untracked content-hashed shared chunks", () => {
    test("#when an SDK edit moves a hit into a chunk with a new hash #then the hit keeps one stable key, so the allowlist does not churn", () => {
      const root = mkdtempSync(join(tmpdir(), "agent-command-scan-"))
      const dir = "packages/omo-senpi/plugin/runtime/omo-sdk"
      const git = (...args: string[]) => expect(Bun.spawnSync(["git", ...args], { cwd: root }).exitCode).toBe(0)
      try {
        mkdirSync(join(root, dir), { recursive: true })
        writeFileSync(join(root, dir, "chunk-ah96wh9z-dX84b7qM9_aM_2Pv.js"), 'spawn("/usr/local/bin/omo")\n')
        writeFileSync(join(root, dir, "chunk-ry1jnhe5-dX84b7qM9_aM_2Pv.js"), 'spawn("/opt/bin/omo")\n')
        git("init", "-q")
        const before = collectHits(root)

        rmSync(join(root, dir, "chunk-ry1jnhe5-dX84b7qM9_aM_2Pv.js"))
        writeFileSync(join(root, dir, "chunk-0k3f9q2z-Zq81cN0aVx7LmT4e.js"), 'spawn("/opt/bin/omo")\n')
        expect(before).toEqual([`${dir}/chunk-*.js: /bin/omo x2`])
        expect(collectHits(root)).toEqual(before)
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    })
  })
})
