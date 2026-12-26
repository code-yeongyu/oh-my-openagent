import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { isolationDetails, isolationLine } from "../isolation"
import {
  cleanupIsolationProjects,
  isolatedSpec,
  isolationSettings,
  makeIsolationManager,
  tempGitRepo,
  WritingRunner,
} from "../manager/__fixtures__/isolation-fakes"
import type { RunnerOutcome } from "../runners/in-process/child-handle"
import { createTaskLifecycle } from "./create"
import { NO_HOST_ENDPOINT } from "./host-session"
import type { ResidencyRegistry } from "./port"

// omo#17825: a child whose turn was cancelled or failed can still run, and what it writes then is work, too.

const children: Bun.Subprocess[] = []
afterEach(async () => {
  for (const child of children.splice(0)) {
    child.kill()
    await child.exited
  }
  await cleanupIsolationProjects()
})

const CANCELLED: RunnerOutcome = { status: "cancelled" }
const FAILED = { status: "error", failure: { kind: "child-turn-failed", message: "boom" } } as RunnerOutcome

/** An isolated child that wrote one file. `own`: it is a process of its own, which its teardown ends if `obeys`. */
async function world(options: { readonly own: boolean; readonly obeys?: boolean }) {
  const fixture = tempGitRepo()
  const runner = new WritingRunner([{ path: "early.txt", content: "early\n" }])
  const child = options.own ? Bun.spawn(["sleep", "60"]) : undefined
  if (child !== undefined) children.push(child)
  runner.childPid = child?.pid
  const { manager, store, isolation } = makeIsolationManager({ fixture, runner })
  const started = await manager.start(isolatedSpec())
  if (started.kind !== "started") throw new Error("spawn refused")
  const id = started.task_id
  const end = async () => {
    child?.kill()
    await child?.exited
  }
  const registryOf = (resident: () => boolean): ResidencyRegistry => {
    const handle = {
      task_id: id,
      kind: options.own ? ("rpc" as const) : ("in-process" as const),
      pid: child?.pid,
      abort: async () => {},
      terminate: async () => (options.obeys === false ? undefined : end()),
      dispose: async () => {},
    }
    return {
      get: (taskId) => (taskId === id && resident() ? handle : undefined),
      entries: () => (resident() ? [handle] : []),
      forget: (taskId, forgotten) => manager.forget(taskId, forgotten),
      hasPendingSends: () => false,
    }
  }
  const lifecycle = (resident: () => boolean) =>
    createTaskLifecycle({
      hostEndpoint: NO_HOST_ENDPOINT,
      store,
      registry: registryOf(resident),
      config: isolationSettings(),
      isolation,
    })
  const record = () => {
    const loaded = store.load(id)
    if (loaded?.isolation === undefined) throw new Error("the record is gone")
    return { ...loaded, isolation: loaded.isolation }
  }
  const { merged_dir: clone, base_dir: baseDir } = record().isolation
  return {
    id,
    store,
    end,
    record,
    baseDir,
    merge: () => record().isolation.merge_result,
    writeLate: () => writeFileSync(join(clone, "late.txt"), "late\n"),
    async endTurn(outcome: RunnerOutcome) {
      const terminal = manager.waitFor(id)
      runner.settle(id, outcome)
      await terminal
    },
    tearDown: () => lifecycle(() => manager.getResidentHandle(id) !== undefined).destroyResidentTask(id, "cancel"),
    startAnotherSession: () => lifecycle(() => false).reconcileOnSessionStart("session-resumed"),
  }
}

describe("a child that runs on after its turn was cancelled or failed", () => {
  test.each([
    ["cancelled", CANCELLED],
    ["failed", FAILED],
  ])(
    "#given its turn was %s #when it writes more before it stops #then that is saved beside the first patch",
    async (_, outcome) => {
      const child = await world({ own: true })
      await child.endTurn(outcome)
      const patch = readFileSync(child.merge()?.patchPath ?? "", "utf8")
      expect(patch).toContain("early.txt")
      expect([child.merge()?.childMayRun, existsSync(child.baseDir)]).toEqual([true, true])

      child.writeLate()
      await child.tearDown()

      const merge = child.merge()
      const later = merge?.lateWorkDir ?? ""
      expect(readFileSync(join(later, "root.patch"), "utf8")).toContain("late.txt")
      expect(readFileSync(merge?.patchPath ?? "", "utf8")).toBe(patch)
      expect([merge?.childMayRun, existsSync(child.baseDir)]).toEqual([undefined, false])
      const details = isolationDetails(child.record())
      expect(details === undefined ? "" : isolationLine(details)).toContain(later)
    },
  )

  test("#given it writes nothing more #when it has stopped #then its clone goes and nothing is added", async () => {
    const child = await world({ own: true })
    await child.endTurn(CANCELLED)
    await child.tearDown()

    expect(child.merge()).toMatchObject({ kind: "retained", changesApplied: false })
    expect([child.merge()?.childMayRun, child.merge()?.lateWorkDir]).toEqual([undefined, undefined])
    expect(existsSync(join(child.store.stateDir, "isolation", `${child.id}-late`))).toBe(false)
    expect(existsSync(child.baseDir)).toBe(false)
  })

  test("#given its teardown did not stop it #when it stops later #then the next session saves the rest", async () => {
    const child = await world({ own: true, obeys: false })
    await child.endTurn(CANCELLED)
    await child.tearDown()
    await child.startAnotherSession()
    expect([child.merge()?.childMayRun, existsSync(child.baseDir)]).toEqual([true, true])

    child.writeLate()
    await child.end()
    await child.startAnotherSession()

    expect(readFileSync(join(child.merge()?.lateWorkDir ?? "", "root.patch"), "utf8")).toContain("late.txt")
    expect(existsSync(child.baseDir)).toBe(false)
  })

  test("#given it had stopped before its turn was reported #when that is settled #then its clone goes at once", async () => {
    const child = await world({ own: true })
    await child.end()
    await child.endTurn(CANCELLED)

    expect([child.merge()?.kind, child.merge()?.childMayRun]).toEqual(["retained", undefined])
    expect(existsSync(child.baseDir)).toBe(false)
  })

  test("#given it runs inside omo and its turn never ends #when another session starts #then its work is not taken for finished", async () => {
    const child = await world({ own: false })
    child.store.transition(child.id, { type: "cancel", timestamp: new Date().toISOString() })

    await child.startAnotherSession()

    expect([child.merge(), existsSync(child.baseDir)]).toEqual([undefined, true])
  })
})
