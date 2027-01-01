import { extraPreviewWrites } from "./worktree-preview.test-support"
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { closeSync, existsSync, openSync, renameSync, writeFileSync, writeSync } from "node:fs"
import { join } from "node:path"
import { cleanupLinkFixtures } from "./completion-links.test-support"
import { a, saved, saveFixtures } from "./worktree-save.test-support"
import type { GitExec } from "../git"

const setup = saveFixtures()
const writes = 35 + extraPreviewWrites
// Keep the five uninterrupted controls from the five interleaved traces.
beforeAll(async () => {
  await setup()
  await cleanupLinkFixtures()
})

for (const crash of [true, false])
  for (const method of ["descriptor", "editor rename"] as const) {
    for (let stop = 1; stop <= writes + 5; stop++) {
      describe(`#given an editor using ${method} #when ${crash ? "interrupted" : "continuing"} at write ${stop}`, () => {
        let fixture: Awaited<ReturnType<typeof setup>>
        let fd: number | undefined
        const runId = "step-" + stop
        const message = "Editor save " + stop + " " + method
        const save = (text: string) => {
          if (fd !== undefined) writeSync(fd, text, 0)
          else {
            const file = join(fixture.root, a)
            writeFileSync(file + ".save", text)
            renameSync(file + ".save", file)
          }
        }
        afterAll(async () => {
          if (fd !== undefined) closeSync(fd)
          await cleanupLinkFixtures()
        })
        beforeAll(async () => {
          fixture = await setup()
          const { tree, run, root } = fixture
          if (method === "descriptor") fd = openSync(join(root, a), "r+")
          let injected = false
          let step = 0,
            interrupted = false
          const interrupt = () => {
            if (++step !== stop) return
            injected = true
            if (crash) throw new Error("cut power")
            save(message)
          }
          const exec: GitExec = {
            async run(argv, options) {
              const result = await tree.exec.run(argv, options)
              if (
                argv.some((arg) =>
                  [
                    "commit-tree",
                    "merge-tree",
                    "merge",
                    "worktree",
                    "update-ref",
                    "read-tree",
                    "update-index",
                    "write-tree",
                  ].includes(arg),
                )
              )
                interrupt()
              return result
            },
          }
          try {
            await run({ exec, afterPublicationWrite: interrupt }, runId)
          } catch (error) {
            expect((error as Error).message).toBe("cut power")
            interrupted = true
          }
          if (crash || !injected) save(message)
          expect(injected).toBe(stop <= writes)
          expect(interrupted).toBe(crash && injected)
          if (!injected) expect(step).toBe(writes)
        })
        test("#then a sync and retry preserve the editor's bytes", async () => {
          const { run, sync, root } = fixture
          const file = join(root, a)
          await sync()
          const retry = await run({}, runId)
          if (method === "editor rename") expect(retry.outcome).not.toBe("merged")
          expect(saved(root, message, runId)).toBe(true)
          if (!existsSync(file)) throw new Error("missing working file")
          save("Later " + message)
          expect(saved(root, "Later " + message, runId)).toBe(true)
        })
      })
    }
  }
