import { describe, expect, test } from "bun:test"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { assertIndexedBundleMatches, readIndexedBundle, writeBundleIfChanged } from "./indexed-bundle-check"

function createTempRepo(): {
  readonly root: string
  readonly git: (...args: string[]) => void
  readonly cleanup: () => void
} {
  const root = mkdtempSync(join(tmpdir(), "omo-indexed-bundle-check-"))
  const git = (...args: string[]): void => {
    const done = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: root })
    if (done.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${done.stderr.toString()}`)
  }
  git("init", "-q")
  return {
    root,
    git,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  }
}

describe("indexed bundle freshness check", () => {
  test("#given stale bytes committed and fresh bytes rebuilt on disk without staging #when checked against the git index #then it fails as stale", async () => {
    const repo = createTempRepo()
    try {
      const rel = "packages/omo-native/bin/lib/example.generated.js"
      const abs = join(repo.root, rel)
      mkdirSync(join(repo.root, "packages/omo-native/bin/lib"), { recursive: true })
      writeFileSync(abs, "stale-committed-bytes\n")
      repo.git("add", rel)
      repo.git("commit", "-q", "-m", "commit stale bundle")

      // Simulate `bun install` running `prepare` -> `bun run build`, which overwrites the disk file before tests run.
      writeFileSync(abs, "fresh-rebuilt-bytes\n")

      expect(await readIndexedBundle(repo.root, rel)).toBe("stale-committed-bytes\n")
      await expect(
        assertIndexedBundleMatches({
          repoRoot: repo.root,
          relativePath: rel,
          expected: "fresh-rebuilt-bytes\n",
          staleMessage: "Example bundle is stale",
        }),
      ).rejects.toThrow("Example bundle is stale")
    } finally {
      repo.cleanup()
    }
  })

  test("#given an untracked file present only on disk #when checked against the git index #then readIndexedBundle returns null and assert rejects", async () => {
    const repo = createTempRepo()
    try {
      const rel = "packages/omo-native/bin/lib/untracked.generated.js"
      const abs = join(repo.root, rel)
      mkdirSync(join(repo.root, "packages/omo-native/bin/lib"), { recursive: true })
      writeFileSync(abs, "fresh-bytes\n")

      expect(await readIndexedBundle(repo.root, rel)).toBeNull()
      await expect(
        assertIndexedBundleMatches({
          repoRoot: repo.root,
          relativePath: rel,
          expected: "fresh-bytes\n",
          staleMessage: "Untracked bundle is stale",
        }),
      ).rejects.toThrow("Untracked bundle is stale")
    } finally {
      repo.cleanup()
    }
  })

  test("#given matching bytes staged in the git index #when checked #then it passes", async () => {
    const repo = createTempRepo()
    try {
      const rel = "packages/omo-native/bin/lib/current.generated.js"
      const abs = join(repo.root, rel)
      mkdirSync(join(repo.root, "packages/omo-native/bin/lib"), { recursive: true })
      writeFileSync(abs, "fresh-bytes\n")
      repo.git("add", rel)

      await expect(
        assertIndexedBundleMatches({
          repoRoot: repo.root,
          relativePath: rel,
          expected: "fresh-bytes\n",
          staleMessage: "Current bundle is stale",
        }),
      ).resolves.toBeUndefined()
    } finally {
      repo.cleanup()
    }
  })

  test("#given writeBundleIfChanged #when target is missing, stale, or already matching #then it reports updated vs current accurately", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omo-write-bundle-"))
    try {
      const target = join(dir, "bundle.generated.js")
      expect(await writeBundleIfChanged(target, "v1\n")).toBe("updated")
      expect(await writeBundleIfChanged(target, "v1\n")).toBe("current")
      expect(await writeBundleIfChanged(target, "v2\n")).toBe("updated")
      expect(await writeBundleIfChanged(target, "v2\n")).toBe("current")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
