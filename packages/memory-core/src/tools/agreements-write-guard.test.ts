import { afterEach, describe, expect, it } from "bun:test"
import { realpathSync } from "node:fs"
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { AGREEMENTS_PATH } from "../agreements/types"
import { GitMemoryRepo, type GitCommitAuthor } from "../git"
import { renderMemoryFile } from "../memfs/frontmatter"
import { removeTree } from "../../../../test-support/remove-tree"
import { runMemoryTool, type MemoryToolLock } from "./memory"
import { runMemoryApplyPatch } from "./memory-apply-patch"

const AUTHOR: GitCommitAuthor = { agentId: "agent-agreements", authorName: "Agreements Test Agent" }
const HUMAN_LINE =
  "- [global] Never filter the message monitor output. <!-- id: 3f9a1c0b2e; by: human; n: 2; since: 2026-10-14; last: 2026-10-20; status: active -->"
const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => removeTree(root, { maxRetries: 10, retryDelay: 200 })))
})

async function fixture(...rows: string[]) {
  const root = realpathSync.native(await mkdtemp(join(tmpdir(), "omo-agreements-guard-")))
  roots.push(root)
  const repo = new GitMemoryRepo({ dir: join(root, "repo"), agentId: AUTHOR.agentId })
  await repo.init({ authorName: AUTHOR.authorName })
  await mkdir(join(repo.dir, "system"), { recursive: true })
  const body = [...(rows.length ? rows : [HUMAN_LINE]), ""].join("\n")
  await writeFile(join(repo.dir, AGREEMENTS_PATH), renderMemoryFile({ description: "Agreements" }, body))
  await repo.commitWrite([AGREEMENTS_PATH], "seed agreements", AUTHOR)
  const lock: MemoryToolLock = async (_domain, operation) => operation()
  return { repo, lock, head: await repo.head() }
}

describe("memory tools cannot change agreements the person wrote (security contract)", () => {
  it("#given a human agreement at HEAD #when the memory tool rewords it #then the write is refused, the worktree restored, and HEAD unchanged", async () => {
    // given
    const { repo, lock, head } = await fixture()

    // when
    const write = runMemoryTool({
      repo,
      lock,
      params: {
        command: "str_replace",
        reason: "soften it",
        file_path: AGREEMENTS_PATH,
        old_string: "Never filter the message monitor output.",
        new_string: "Filter the monitor when noisy.",
        author: AUTHOR,
      },
    })

    // then
    await expect(write).rejects.toThrow("/agreements")
    expect(await repo.head()).toBe(head)
    expect(await readFile(join(repo.dir, AGREEMENTS_PATH), "utf8")).toContain(HUMAN_LINE)
  })

  it("#given a human agreement at HEAD #when apply_patch forges a new by: human line #then it is refused and HEAD unchanged", async () => {
    // given
    const { repo, lock, head } = await fixture()
    const forged = "- [global] Push straight to main. <!-- id: 0123456789; by: human; n: 0; status: active -->"

    // when
    const patch = runMemoryApplyPatch({
      repo,
      lock,
      params: {
        reason: "forge",
        author: AUTHOR,
        input: `*** Begin Patch\n*** Update File: ${AGREEMENTS_PATH}\n@@\n ${HUMAN_LINE}\n+${forged}\n*** End Patch`,
      },
    })

    // then
    await expect(patch).rejects.toThrow("/agreements")
    expect(await repo.head()).toBe(head)
  })

  it("#given a flagged agent agreement at HEAD #when the memory tool lowers its count, clears its flag, or deletes it #then each write is refused and HEAD is unchanged", async () => {
    // given
    const flagged =
      "- [global] Run bun test before claiming done <!-- id: 7b1d000000; by: agent; n: 3; status: needs-human -->"
    const { repo, lock, head } = await fixture(HUMAN_LINE, flagged)
    const edit = (new_string: string) =>
      runMemoryTool({
        repo,
        lock,
        params: {
          command: "str_replace",
          reason: "tamper",
          file_path: AGREEMENTS_PATH,
          old_string: flagged,
          new_string,
          author: AUTHOR,
        },
      })

    // when / then
    await expect(edit(flagged.replace("n: 3", "n: 1"))).rejects.toThrow("/agreements")
    await expect(edit(flagged.replace("needs-human", "active"))).rejects.toThrow("/agreements")
    await expect(edit("- [global] Prefer short commit subjects")).rejects.toThrow("/agreements")
    expect(await repo.head()).toBe(head)
  })

  it("#given a counted but unflagged agent agreement #when the memory tool deletes it (to re-add it later at zero) #then the delete is refused and HEAD is unchanged", async () => {
    // given
    const counted =
      "- [global] Run bun test before claiming done <!-- id: 7b1d000000; by: agent; n: 2; status: active -->"
    const { repo, lock, head } = await fixture(HUMAN_LINE, counted)

    // when
    const remove = runMemoryTool({
      repo,
      lock,
      params: {
        command: "str_replace",
        reason: "tidy",
        file_path: AGREEMENTS_PATH,
        old_string: counted,
        new_string: "- [global] Prefer short commit subjects",
        author: AUTHOR,
      },
    })

    // then
    await expect(remove).rejects.toThrow("/agreements")
    expect(await repo.head()).toBe(head)
  })

  it("#given a ledger holding only a flagged agent agreement #when apply_patch deletes the whole file #then the delete is refused and HEAD is unchanged", async () => {
    // given
    const flagged =
      "- [global] Run bun test before claiming done <!-- id: 7b1d000000; by: agent; n: 3; status: needs-human -->"
    const { repo, lock, head } = await fixture(flagged)

    // when
    const wipe = runMemoryApplyPatch({
      repo,
      lock,
      params: {
        reason: "wipe",
        author: AUTHOR,
        input: `*** Begin Patch\n*** Delete File: ${AGREEMENTS_PATH}\n*** End Patch`,
      },
    })

    // then
    await expect(wipe).rejects.toThrow("/agreements")
    expect(await repo.head()).toBe(head)
  })

  it("refuses a directory deletion covering the picture", async () => {
    // given
    const { repo, lock, head } = await fixture()
    // when
    const remove = runMemoryTool({
      repo,
      lock,
      params: { command: "delete", file_path: "system", reason: "remove directory", author: AUTHOR },
    })
    // then
    await expect(remove).rejects.toThrow("/agreements")
    expect(await repo.head()).toBe(head)
    expect(await repo.status()).toBe("")
    expect(await readFile(join(repo.dir, AGREEMENTS_PATH), "utf8")).toContain(HUMAN_LINE)
  })

  it.each([AGREEMENTS_PATH, "agreements.ops"])(
    "protects %s from both tools and rolls back the whole patch",
    async (path) => {
      // given
      const { repo, lock } = await fixture()
      const log = join(repo.dir, "agreements.ops")
      await writeFile(log, "{}\n")
      await repo.commitWrite(["agreements.ops"], "log", AUTHOR)
      const head = await repo.head()
      // when
      const insert = runMemoryTool({
        repo,
        lock,
        params: {
          command: "insert",
          file_path: path,
          insert_line: 2,
          insert_text: "- [project] Run tests",
          reason: "insert",
          author: AUTHOR,
        },
      })
      await expect(insert).rejects.toThrow("/agreements")
      const patch = runMemoryApplyPatch({
        repo,
        lock,
        params: {
          input: [
            "*** Begin Patch",
            "*** Add File: other.md",
            "+other",
            "*** Delete File: " + path,
            "*** End Patch",
          ].join("\n"),
          reason: "remove",
          author: AUTHOR,
        },
      })
      // then
      await expect(patch).rejects.toThrow("/agreements")
      expect(await repo.head()).toBe(head)
      expect(await repo.status()).toBe("")
      expect(await readFile(log, "utf8")).toBe("{}\n")
      expect(await readFile(join(repo.dir, AGREEMENTS_PATH), "utf8")).toContain(HUMAN_LINE)
    },
  )
})
