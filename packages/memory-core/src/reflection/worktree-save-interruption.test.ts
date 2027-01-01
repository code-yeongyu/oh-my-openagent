import { afterEach, expect, test } from "bun:test"
import { closeSync, existsSync, openSync, renameSync, writeFileSync, writeSync } from "node:fs"
import { join } from "node:path"
import { cleanupLinkFixtures, git } from "./completion-links.test-support"
import { a, saved, setup } from "./worktree-save.test-support"
import type { GitExec } from "../git"

afterEach(cleanupLinkFixtures)

// Interleave the crash points across small independent tests. The bound comes from
// the actual write trace, including the last write and a successful run beyond it.
const groups = 5
for (const crash of [true, false])
  for (const method of ["descriptor", "editor rename"] as const) {
    for (let group = 0; group < groups; group++) {
      test(
        "#given an editor using " +
          method +
          " and a sync #when " +
          (crash ? "interrupted" : "continuing") +
          " at every write (group " +
          (group + 1) +
          ") #then preserve the editor's bytes",
        async () => {
          const { root, run, tree, sync } = await setup()
          const file = join(root, a)
          let saves = 0
          for (let stop = group + 1; ; stop += groups) {
            await git(root, "reset", "--hard", tree.baseSha)
            const fd = method === "descriptor" ? openSync(file, "r+") : undefined
            const message = "Editor save " + stop + " " + method
            const save = (text: string) => {
              if (fd !== undefined) writeSync(fd, text, 0)
              else {
                writeFileSync(file + ".save", text)
                renameSync(file + ".save", file)
              }
            }

            const runId = "step-" + stop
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
                    ["commit-tree", "merge-tree", "update-ref", "read-tree", "update-index", "write-tree"].includes(
                      arg,
                    ),
                  )
                )
                  interrupt()
                return result
              },
            }
            try {
              try {
                await run({ exec, afterPublicationWrite: interrupt }, runId)
              } catch (error) {
                expect((error as Error).message).toBe("cut power")
                interrupted = true
              }
              if (crash || !injected) save(message)
              await sync()
              const retry = await run({}, runId)
              if (method === "editor rename") expect(retry.outcome).not.toBe("merged")
              expect(saved(root, message, runId)).toBe(true)
              if (!existsSync(file)) throw new Error("missing working file")
              save("Later " + message)
              expect(saved(root, "Later " + message, runId)).toBe(true)
              if (!injected) break
              expect(interrupted).toBe(crash)
              saves++
            } finally {
              if (fd !== undefined) closeSync(fd)
            }
          }
          expect(saves).toBeGreaterThan(0)
        },
      )
    }
  }
