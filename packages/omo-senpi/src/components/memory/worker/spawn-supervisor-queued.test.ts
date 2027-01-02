import { expect, test } from "bun:test"
import { once } from "node:events"
import { awaitWithinTestBudget, useTestTimeout } from "../../../../../../test-support/test-deadline"
import { existsSync } from "node:fs"
import { pidAlive, probeUntil } from "./process-liveness.test-support"
import { readRunJson } from "./run-artifacts"
import { withTestCleanup } from "./supervisor-cleanup.test-support"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { acquireReflectionRunLease, GitMemoryRepo } from "@oh-my-opencode/memory-core"
import { withSlotHarness } from "./supervisor-slot.test-support"
import { runReflectionChild } from "./spawn-supervisor"

const TEST_TIMEOUT_MS = 60_000

test.each(["normal", "slow exit"])(
  "the real parent waits beyond its original deadline while the supervisor queues (%s)",
  async (mode) => {
    useTestTimeout(TEST_TIMEOUT_MS)
    const deadline = Date.now() + TEST_TIMEOUT_MS
    let supervisorPid: number | undefined
    let root = ""
    await withTestCleanup(
      async () => {
        await withSlotHarness(TEST_TIMEOUT_MS, async (harness) => {
          root = harness.root
          const holder = await acquireReflectionRunLease(harness.locks)
          let completion: ReturnType<typeof runReflectionChild> | undefined
          await withTestCleanup(
            async () => {
              const run = await harness.makeRun("parent-waiter")
              const queuedAt = Date.now() - 60_000
              const queued = harness.waitQueued(1)
              completion = runReflectionChild(
                {
                  runId: run.id,
                  attempt: 1,
                  category: "quick",
                  conversationIds: [],
                  model: "fixture/model",
                  kind: "reflection",
                  trigger: "manual",
                  mergePolicy: "auto",
                  detached: true,
                  hardDeadlineAt: queuedAt + 10_000,
                  memoryRoot: harness.root,
                  command: run.manifest.command,
                  args: run.manifest.args,
                  cwd: harness.root,
                  env: run.manifest.env,
                  worktree: {
                    parent: new GitMemoryRepo({ dir: run.paths.repo, agentId: run.id }),
                    dir: run.paths.repo,
                    branch: "fixture",
                    baseSha: "fixture",
                    gitFilePath: join(run.paths.repo, ".git"),
                    gitFileSnapshot: "",
                    commonConfigPath: join(run.paths.repo, "config"),
                    commonConfigSnapshot: null,
                    exec: {
                      run: async () => {
                        throw new Error("spawn must not run git")
                      },
                    },
                  },
                  paths: {
                    sessionDir: run.runDir,
                    worktree: run.paths.repo,
                    gitCommonDir: run.paths.repo,
                    transcript: "",
                    persona: "",
                    prompt: "",
                    commitMessage: "",
                  },
                },
                {
                  now: () => queuedAt,
                  supervisorPath:
                    mode === "normal"
                      ? fileURLToPath(new URL("./memory-run-supervisor.ts", import.meta.url))
                      : fileURLToPath(new URL("./__fixtures__/supervisor-slow-exit.ts", import.meta.url)),
                },
              )
              // Observe rejection immediately; the assertion below still awaits the original result.
              void completion.catch(() => undefined)
              await queued
              const started = harness.waitStarted(run.id)
              await holder.release()
              await started
              harness.release(run.id)
              expect(await completion).toMatchObject({ code: 0, timedOut: false })
              const ledger = await readRunJson<{ pid: number }>(join(run.runDir, "ledger.json"))
              supervisorPid = ledger.pid
              if (mode === "slow exit") {
                await harness.waitStarted(`${run.id}-supervisor`)
                const socket = harness.sockets.get(`${run.id}-supervisor`)
                if (socket === undefined) throw new Error("slow supervisor did not connect")
                const closed = once(socket, "close")
                harness.flow()
                await awaitWithinTestBudget(closed, "slow supervisor connection close")
                expect(pidAlive(supervisorPid)).toBe(true)
              }
            },
            async () => {
              await holder.release()
              harness.flow()
              if (completion !== undefined) await Promise.allSettled([completion])
            },
          )
        })
        if (supervisorPid === undefined) throw new Error("supervisor pid was not recorded")
        expect({ rootExists: existsSync(root), supervisorAlive: pidAlive(supervisorPid) }).toEqual({
          rootExists: false,
          supervisorAlive: false,
        })
      },
      async () => {
        // Also reap the delayed fixture when this regression is run against the old cleanup.
        const pid = supervisorPid
        if (pid !== undefined && !(await probeUntil(() => !pidAlive(pid), Math.max(0, deadline - Date.now())))) {
          throw new Error(`supervisor pid ${pid} survived the test`)
        }
      },
    )
  },
  TEST_TIMEOUT_MS,
)
