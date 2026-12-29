import { afterEach, describe, expect, it } from "bun:test"
import { realpathSync } from "node:fs"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createNodeGitExec, GitMemoryRepo } from "../git"
import { disableFixtureAutoMaintenance } from "../git/test-repo-config.test-support"
import { findFactsBatchReceipt } from "./recovery"
import { removeTree } from "../../../../test-support/remove-tree"

const tempDirs: string[] = []
const git = createNodeGitExec()

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => removeTree(dir, { maxRetries: 10, retryDelay: 200 })))
})

async function run(dir: string, argv: readonly string[]): Promise<void> {
  const identity = {
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@t",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@t",
  }
  const result = await git.run(argv, { cwd: dir, timeoutMs: 30_000, env: { ...process.env, ...identity } })
  if (result.code !== 0) throw new Error(`git ${argv.join(" ")}: ${result.stderr}`)
}

describe("findFactsBatchReceipt", () => {
  it("#given batch trailers written in every way a trailer parses #when a receipt is looked up #then it is the commit a scan of the whole history finds", async () => {
    const dir = realpathSync.native(await mkdtemp(join(tmpdir(), "facts-receipt-")))
    tempDirs.push(dir)
    await run(dir, ["init", "-q", "-b", "main"])
    disableFixtureAutoMaintenance(dir)
    const commit = (message: string) => run(dir, ["commit", "-q", "--allow-empty", "--cleanup=verbatim", "-m", message])
    await commit("plain")
    await commit("facts\n\nGenerated-By: x\nOmo-Facts-Batch: twice\nOmo-Writer: x\n")
    await commit("spacing\n\nOmo-Facts-Batch:none\nOther: y")
    await commit("spacing\n\nOmo-Facts-Batch:   \t wide\r\nOther: y\r\n")
    await commit("two paragraphs\n\nbody\n\nOmo-Facts-Batch: first\n\nmore\nOmo-Facts-Batch: last\n")
    await commit("only mentioned in the subject Omo-Facts-Batch: subject")
    await commit("quoted\n\n  Omo-Facts-Batch: indented\nsee Omo-Facts-Batch: inline\n")
    await commit("case\n\nomo-facts-batch: lower\nOmo-Facts-Batch: UPPER\n")
    await commit("pattern characters\n\nOmo-Facts-Batch: a.*[b](c)+$^\\d?\n")
    await commit("longer id\n\nOmo-Facts-Batch: twice-2\n")
    await run(dir, ["checkout", "-q", "-b", "side", "HEAD~3"])
    await commit("side\n\nOmo-Facts-Batch: side\n")
    await run(dir, ["checkout", "-q", "main"])
    await run(dir, ["merge", "-q", "--no-ff", "-m", "merge\n\nOmo-Facts-Batch: merge\n", "side"])
    await commit("again\n\nOmo-Facts-Batch: twice\n")
    const repo = new GitMemoryRepo({ dir, agentId: "agent" })
    const history = await repo.log()

    const found: string[] = []
    for (const id of [
      ...["twice", "none", "wide", "first", "last", "subject", "indented", "inline", "lower", "upper", "UPPER"],
      ...["a.*[b](c)+$^\\d?", "a", ".*", "twice-2", "twice-", "side", "merge", "missing"],
    ]) {
      const receipt = await findFactsBatchReceipt(repo, id)
      expect(receipt).toEqual(history.find((entry) => entry.trailers["Omo-Facts-Batch"] === id))
      if (receipt !== undefined) found.push(id)
    }

    expect(found).toEqual(["twice", "none", "wide", "last", "UPPER", "a.*[b](c)+$^\\d?", "twice-2", "side", "merge"])
  })
})
