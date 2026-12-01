import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test"
import { existsSync } from "node:fs"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import {
  cleanupBaseReplacedFixtures,
  git,
  integrate,
  replaceHistory,
  validatedDream,
} from "./worktree-integration-base-replaced.test-support"

setDefaultTimeout(30_000)

afterEach(cleanupBaseReplacedFixtures)

const commitAll = async (dir: string, message: string) => {
  await git(dir, ["add", "-A"])
  await git(dir, ["commit", "-q", "-m", message])
}

// A history replacement can be the owner deliberately removing memory (a purge). A run made before it must
// never carry that content back, so any path the run touched that the new history removed or changed stops
// the run before a rebase is attempted, and the record names the path.
const PURGE_CASES = [
  {
    name: "modify/delete: the run edited a note the new history removed",
    change: async (dir: string) => {
      await writeFile(join(dir, "memory.md"), "base\nderived\n")
      await commitAll(dir, "reflect: extend memory")
    },
    edits: { remove: ["memory.md"] },
    gone: "memory.md",
  },
  {
    name: "delete/modify: the run deleted a note the new history changed",
    change: async (dir: string) => {
      await git(dir, ["rm", "-q", "memory.md"])
      await commitAll(dir, "reflect: retire memory")
    },
    edits: { write: { "memory.md": "rewritten by the owner\n" } },
    gone: "memory.md",
  },
  {
    name: "rename from a removed note: the run moved a note the new history removed",
    change: async (dir: string) => {
      await git(dir, ["mv", "memory.md", "kept.md"])
      await commitAll(dir, "reflect: rename memory")
    },
    edits: { remove: ["memory.md"] },
    gone: "memory.md",
  },
] as const

describe("integration onto a replaced history never carries removed memory back (#15918 condition 1)", () => {
  for (const scenario of PURGE_CASES) {
    it(`#given ${scenario.name} #when integrating #then it ends base_replaced naming the path and the parent is untouched`, async () => {
      // given
      const { parentDir, worktree, validated } = await validatedDream(scenario.change)
      const snapshot = await replaceHistory(parentDir, scenario.edits)

      // when
      const result = await integrate(worktree, validated)

      // then
      expect(result.outcome).toBe("no_changes")
      expect(result.reason).toBe("base_replaced")
      expect(result.detail).toContain(`removed or changed in the replaced history: ${scenario.gone}`)
      expect(await git(parentDir, ["rev-parse", "HEAD"])).toBe(snapshot)
      expect(await git(parentDir, ["status", "--porcelain"])).toBe("")
      expect(existsSync(join(parentDir, "kept.md"))).toBe(false)
    })
  }
})

describe("memory.integrate_after_history_replace (#15918 condition 3)", () => {
  it("#given rebasing onto a replaced history is switched off #when a run that would apply cleanly integrates #then it ends base_replaced and the parent is untouched", async () => {
    // given
    const { parentDir, worktree, validated } = await validatedDream()
    const snapshot = await replaceHistory(parentDir, { write: { "memory.md": "base\n" } })

    // when
    const result = await integrate(worktree, validated, false)

    // then
    expect(result.outcome).toBe("no_changes")
    expect(result.reason).toBe("base_replaced")
    expect(await git(parentDir, ["rev-parse", "HEAD"])).toBe(snapshot)
    expect(existsSync(join(parentDir, "learned.md"))).toBe(false)
  })

  it("#given rebasing onto a replaced history is switched on #when the same run integrates #then it merges", async () => {
    // given
    const { parentDir, worktree, validated } = await validatedDream()
    await replaceHistory(parentDir, { write: { "memory.md": "base\n" } })

    // when
    const result = await integrate(worktree, validated, true)

    // then
    expect(result.outcome).toBe("merged")
    expect(existsSync(join(parentDir, "learned.md"))).toBe(true)
  })
})
