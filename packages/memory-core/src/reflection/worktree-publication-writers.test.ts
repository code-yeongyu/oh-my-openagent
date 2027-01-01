import { afterEach, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { join } from "node:path"
import { commitMemoryWrite } from "../tools/commit-write"
import { cleanupLinkFixtures, git, put, read } from "./completion-links.test-support"
import { note } from "./completion-dream.test-support"
import { integrateValidatedReflection } from "./worktree-integration"
import { saveFixtures, a, before } from "./worktree-save.test-support"

afterEach(cleanupLinkFixtures)
const setup = saveFixtures()

for (const stopped of [true, false]) {
  test(`#given a publisher that ${stopped ? "stops" : "is still writing"} #when sync, reflection and a memory tool arrive #then all three finish under the writer lock`, async () => {
    const { tree, root, run, writer, sync, validated } = await setup("append")
    const lock = join(root, ".git/index.lock")
    const marker = join(root, ".git/omo-reflection-publication")
    const tool = "reference/tool.md"
    let arrivals: Promise<unknown[]> | undefined
    const meet = () =>
      Promise.all([
        sync(),
        integrateValidatedReflection(tree, {
          mode: "auto",
          validated,
          summary: "Tidy",
          runId: "run-1",
          withWriterLock: writer,
        }),
        commitMemoryWrite({
          repo: tree.parent,
          lock: (_, op) => writer(op),
          reason: "Tool save",
          author: { agentId: "agent-one", authorName: "Memory" },
          successLabel: "Saved",
          async apply() {
            expect(existsSync(lock) || existsSync(marker)).toBe(false)
            await put(root, tool, note("Tool change."))
            return { affectedPaths: [tool] }
          },
        }),
      ])
    if (stopped) {
      const child = Bun.spawnSync(
        [
          process.execPath,
          "-e",
          `
        import {withLock,createLockRecord} from "../locks"
        import {publish} from "./worktree-publication"
        import {createNodeGitExec} from "../git/exec"
        import {existsSync} from "node:fs"
        import {join} from "node:path"
        const [dir,head,commit]=process.argv.slice(1)
        const tree={parent:{dir},exec:createNodeGitExec(),commonConfigPath:join(dir,".git/config"),afterPublicationWrite(){
          if(!existsSync(join(dir,"reference/a.md")))process.exit(17)
        }}
        await withLock(join(dir,"../runtime/locks/memory-write.lock"),await createLockRecord("publisher"),()=>
          publish(tree,{head,commit},{attempts:1,delayMs:0,sleep:async()=>{}},false,"run-1",async()=>false))
      `,
          root,
          tree.baseSha,
          validated.tipSha,
        ],
        { cwd: import.meta.dir },
      )
      expect(child.exitCode, child.stderr.toString()).toBe(17)
      expect(existsSync(lock)).toBe(true)
      expect(existsSync(join(root, "../runtime/locks/memory-write.lock"))).toBe(true)
      arrivals = meet()
    } else {
      const result = await writer(() =>
        run({
          afterPublicationWrite() {
            if (arrivals || existsSync(join(root, a))) return
            expect(existsSync(lock)).toBe(true)
            arrivals = meet()
          },
        }),
      )
      expect(result.outcome).toBe("merged")
    }
    expect(arrivals).toBeDefined()
    const results = await arrivals
    expect(results?.[1]).toMatchObject({ outcome: "merged" })
    expect(await read(root, a)).toBe(before + "Extra.\n")
    expect(await git(root, "show", "HEAD:" + tool)).toContain("Tool change.")
    expect(await git(root, "show", "HEAD:reference/synced.md")).toContain("Unrelated sync.")
    expect(await git(root, "status", "--porcelain")).toBe("")
    expect(existsSync(lock) || existsSync(marker)).toBe(false)
  })
}
