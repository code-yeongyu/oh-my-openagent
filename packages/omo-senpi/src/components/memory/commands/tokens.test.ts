import { afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, mkdir, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  AGREEMENTS_LOG_PATH,
  line,
  AGREEMENTS_PATH,
  GitMemoryRepo,
  compileMemoryBlock,
  renderMemoryFile,
} from "@oh-my-opencode/memory-core"

import { estimateSystemTokens as estimateCommittedTokens } from "../status"
import { estimateSystemTokens } from "./tokens"
import { realpathSync } from "node:fs"
import { removeTree } from "../../../../../../test-support/remove-tree"

const tempDirs: string[] = []

async function tempRepo(): Promise<string> {
  const dir = realpathSync.native(await mkdtemp(join(tmpdir(), "memory-tokens-")))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => removeTree(dir, { maxRetries: 10, retryDelay: 200 })))
})

describe("estimateSystemTokens", () => {
  test("#given only agreement receipts #when estimated #then no prompt tokens are charged", async () => {
    const dir = await tempRepo()
    const receipts = Array.from(
      { length: 1500 },
      (_, i) => `<!-- agreement-event: ${i.toString(16).padStart(64, "0")} -->`,
    )
    await mkdir(join(dir, "system"))
    await writeFile(join(dir, AGREEMENTS_PATH), renderMemoryFile({ description: "Ledger" }, receipts.join("\n")))

    const estimate = await estimateSystemTokens(dir)

    expect(estimate.totalTokens).toBe(0)
  })

  test("#given a visible agreement #when estimated from disk and HEAD #then both charge the compiled section", async () => {
    const agentId = "estimate"
    const repo = new GitMemoryRepo({ dir: await tempRepo(), agentId })
    const body = [
      "- [project] Keep 한글 visible. <!-- id: 0123456789; by: human; n: 3; since: 2026-10-01; status: needs-human -->",
      `<!-- agreement-event: ${"a".repeat(64)} -->`,
    ].join("\n")
    const content = renderMemoryFile({ description: "Ledger" }, body)
    await repo.init({ seedFiles: [{ relativePath: AGREEMENTS_PATH, content }] })
    const block = await compileMemoryBlock(repo, { agentId })
    const section = block.match(/<agreements>[\s\S]*?<\/agreements>/)?.[0]
    if (!section) throw new Error("Missing compiled agreement")
    const bytes = Buffer.byteLength(section)

    const estimate = await estimateSystemTokens(repo.dir)
    const committed = await estimateCommittedTokens(repo, "HEAD")

    expect(estimate.files).toEqual([{ path: AGREEMENTS_PATH, bytes, tokens: Math.ceil(bytes / 4) }])
    expect(estimate.totalTokens).toBe(Math.ceil(bytes / 4))
    expect(committed).toBe(Math.floor(bytes / 4))
  })

  test("#given no system directory #when estimated #then the total is zero", async () => {
    // given
    const dir = await tempRepo()

    // when
    const estimate = await estimateSystemTokens(dir)

    // then
    expect(estimate.totalTokens).toBe(0)
    expect(estimate.files).toEqual([])
  })

  test("#given system files including nested paths #when estimated #then tokens are bytes/4 per file sorted by size", async () => {
    // given
    const dir = await tempRepo()
    await mkdir(join(dir, "system", "projects"), { recursive: true })
    await writeFile(join(dir, "system", "persona.md"), renderMemoryFile({ description: "Persona" }, "a".repeat(140)))
    await writeFile(
      join(dir, "system", "projects", "index.md"),
      renderMemoryFile({ description: "Nested" }, "b".repeat(8)),
    )
    await writeFile(join(dir, "external", "ignored.md"), "c".repeat(400)).catch(async () => {
      await mkdir(join(dir, "external"), { recursive: true })
      await writeFile(join(dir, "external", "ignored.md"), "c".repeat(400))
    })

    // when
    const estimate = await estimateSystemTokens(dir)

    // then
    expect(estimate.files).toEqual([
      { path: "system/persona.md", bytes: 210, tokens: 53 },
      { path: "system/projects/index.md", bytes: 179, tokens: 45 },
    ])
    expect(estimate.totalBytes).toBe(391)
    expect(estimate.totalTokens).toBe(98)
  })

  test("#given a file whose byte length is not divisible by four #when estimated #then the file rounds up", async () => {
    // given
    const dir = await tempRepo()
    await mkdir(join(dir, "system"), { recursive: true })
    await writeFile(join(dir, "system", "persona.md"), renderMemoryFile({ description: "Odd" }, "abcde"))

    // when
    const estimate = await estimateSystemTokens(dir)

    // then
    expect(estimate.files[0]?.tokens).toBe(19)
    expect(estimate.totalTokens).toBe(19)
  })
})

test("a committed log without a picture contributes its compiled bytes on disk and at HEAD", async () => {
  // given
  const agentId = "estimate"
  const repo = new GitMemoryRepo({ dir: await tempRepo(), agentId })
  const content = line({ op: "add", t: 1, id: "1234567890", text: "Check", scope: "global" }) + "\n"
  await repo.init({ seedFiles: [{ relativePath: AGREEMENTS_LOG_PATH, content }] })
  // when
  const block = await compileMemoryBlock(repo, { agentId })
  const estimate = await estimateSystemTokens(repo.dir)
  const committed = await estimateCommittedTokens(repo, "HEAD")
  // then
  const bytes = Buffer.byteLength(block.match(/<agreements>[\s\S]*?<\/agreements>/)?.[0] ?? "")
  expect(bytes).toBeGreaterThan(0)
  expect(estimate.files).toEqual([{ path: AGREEMENTS_PATH, bytes, tokens: Math.ceil(bytes / 4) }])
  expect(committed).toBe(Math.floor(bytes / 4))
})
