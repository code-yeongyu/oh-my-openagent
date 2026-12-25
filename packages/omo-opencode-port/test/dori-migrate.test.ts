// given / when / then
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { runMigrateCli } from "../src/cli/migrate.ts"
import {
  MIGRATE_EXIT,
  migrate_plan,
  migrate_run,
  readMigrateJournal,
  rollback,
  type MigrateInboxPort,
  type MigrateJournalRecord,
  type MigrateLanePort,
  type MigrateRunDeps,
  type MigrateStepExecutionInput,
} from "../src/features/dori-migrate.ts"
import { DoriSdkError } from "../src/kernel/dori-helpers.ts"

interface FakePortOptions {
  available?: boolean
  failOnStep?: string
  withResolve?: boolean
}

function makeFakeLanePort(options: FakePortOptions = {}) {
  const available = options.available ?? true
  const probeCalls: { laneKey: string; kind: string }[] = []
  const deliverCalls: MigrateStepExecutionInput[] = []
  const rollbackCalls: MigrateStepExecutionInput[] = []
  const resolveCalls: string[] = []
  const port: MigrateLanePort = {
    resolve: async (input) => {
      resolveCalls.push(input.laneKey)
      return { laneKey: input.laneKey, kind: "herdr" }
    },
    probe: async (input) => {
      probeCalls.push({ laneKey: input.laneKey, kind: input.kind })
      return available ? { available: true, probe: "idle" } : { available: false, reason: "hc binary missing" }
    },
    deliver: async (input) => {
      deliverCalls.push({ ...input })
      if (options.failOnStep !== undefined && input.step === options.failOnStep) {
        throw new Error(`deliver exploded at ${input.step}`)
      }
      return { ok: true }
    },
    rollbackStep: async (input) => {
      rollbackCalls.push({ ...input })
      return { ok: true }
    },
  }
  if (options.withResolve === false) {
    delete port.resolve
  }
  return { port, probeCalls, deliverCalls, rollbackCalls, resolveCalls }
}

function makeFakeInboxPort() {
  const entries: Record<string, unknown>[] = [
    { id: "m1", kind: "herdr", target: "herdr", queued: true },
    { id: "m2", kind: "herdr", target: "herdr", queued: true },
  ]
  let moved = false
  let moveCount = 0
  let restoreCount = 0
  const port: MigrateInboxPort = {
    listQueued: async () => entries.map((entry) => ({ ...entry })),
    moveForwardMarker: async (input) => {
      if (moved) return { moved: false, count: entries.length }
      moved = true
      moveCount += 1
      for (const entry of entries) {
        entry["kind"] = input.to
        entry["target"] = input.to
        entry["migratedFrom"] = input.from
      }
      return { moved: true, count: entries.length }
    },
    restoreForwardMarker: async (input) => {
      restoreCount += 1
      moved = false
      for (const entry of entries) {
        if (entry["migratedFrom"] === input.from) {
          entry["kind"] = input.from
          entry["target"] = input.from
          delete entry["migratedFrom"]
        }
      }
      return { ok: true }
    },
  }
  return {
    port,
    entries,
    get moveCount(): number {
      return moveCount
    },
    get restoreCount(): number {
      return restoreCount
    },
    get moved(): boolean {
      return moved
    },
  }
}

function journalText(path: string): string {
  return readFileSync(path, "utf8")
}

describe("migrate_plan (pure planner)", () => {
  test("#given the same source and target kind #when migrate_plan runs #then one skip step", () => {
    // given
    const input = { laneKey: "lane-a", from: "hc", to: "hc" }

    // when
    const steps = migrate_plan(input)

    // then
    expect(steps).toHaveLength(1)
    expect(steps[0]?.action).toBe("skip")
    expect(steps[0]?.target).toBe("hc")
    expect(steps[0]?.reason).toContain("already on hc")
  })

  test("#given a sync probe reporting the target unavailable #when migrate_plan runs #then one defer step naming the reason", () => {
    // given
    const input = {
      laneKey: "lane-a",
      from: "herdr",
      to: "hc",
      probe: () => ({ available: false, reason: "hc binary missing" }) as const,
    }

    // when
    const steps = migrate_plan(input)

    // then
    expect(steps).toHaveLength(1)
    expect(steps[0]?.action).toBe("defer")
    expect(steps[0]?.target).toBe("hc")
    expect(steps[0]?.reason).toContain("target backend hc unavailable")
    expect(steps[0]?.reason).toContain("hc binary missing")
  })

  test("#given an availability map reporting the target unavailable #when migrate_plan runs #then one defer step", () => {
    // given
    const input = { laneKey: "lane-a", from: "opencode", to: "herdr", availability: { herdr: false } }

    // when
    const steps = migrate_plan(input)

    // then
    expect(steps).toHaveLength(1)
    expect(steps[0]?.action).toBe("defer")
    expect(steps[0]?.target).toBe("herdr")
  })

  test("#given distinct kinds and an available target #when migrate_plan runs #then the full plan sequence with rollback inverses", () => {
    // given
    const input = { laneKey: "lane-a", from: "herdr", to: "opencode", probe: () => true }

    // when
    const steps = migrate_plan(input)

    // then
    expect(steps.map((step) => step.action)).toEqual(["plan", "plan", "plan", "plan", "plan", "plan"])
    expect(steps.map((step) => step.step)).toEqual([
      "probe-target",
      "capture-handoff",
      "stage-target",
      "deliver-handoff",
      "move-inbox-marker",
      "verify-target",
    ])
    expect(steps.map((step) => step.inverse)).toEqual([
      null,
      "discard-handoff",
      "unstage-target",
      "retract-handoff",
      "restore-inbox-marker",
      null,
    ])
    for (const step of steps) {
      expect(step.target).toBe("opencode")
      expect(step.from).toBe("herdr")
      expect(step.laneKey).toBe("lane-a")
      expect(step.reason).not.toBe("")
    }
  })

  test("#given an invalid target kind #when migrate_plan runs #then a usage DoriSdkError", () => {
    // given
    const input = { laneKey: "lane-a", from: "herdr", to: "tmux" }

    // when
    let caught: unknown
    try {
      migrate_plan(input)
    } catch (err) {
      caught = err
    }

    // then
    expect(caught).toBeInstanceOf(DoriSdkError)
    const sdkError = caught as DoriSdkError
    expect(sdkError.kind).toBe("usage")
    expect(sdkError.hint).not.toBe("")
  })

  test("#given the exit dialect const #when read #then ok/rollbackNeeded/usage are 0/3/64", () => {
    // given / when
    // then
    expect(MIGRATE_EXIT).toEqual({ ok: 0, rollbackNeeded: 3, usage: 64 })
  })
})

describe("migrate_run + rollback", () => {
  let rootDir = ""
  let journalDir = ""

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), "omo-port-migrate-"))
    journalDir = join(rootDir, "dori", "migrations")
  })

  afterEach(() => {
    rmSync(rootDir, { recursive: true, force: true })
  })

  function makeDeps(overrides: Partial<MigrateRunDeps> = {}): MigrateRunDeps {
    return {
      lanePort: overrides.lanePort ?? {},
      ...(overrides.inboxPort !== undefined ? { inboxPort: overrides.inboxPort } : {}),
      journalDir: overrides.journalDir ?? journalDir,
      ...(overrides.dataDir !== undefined ? { dataDir: overrides.dataDir } : {}),
      ...(overrides.inboxDir !== undefined ? { inboxDir: overrides.inboxDir } : {}),
      now: overrides.now ?? (() => 0),
    }
  }

  test("#given a fake lane port and inbox port #when migrate_run runs #then exit 0, journal sequence plan/start/steps/done, inbox re-pointed once", async () => {
    // given
    const fake = makeFakeLanePort()
    const inbox = makeFakeInboxPort()
    const deps = makeDeps({ lanePort: fake.port, inboxPort: inbox.port })
    const input = { laneKey: "lane-a", from: "herdr", to: "opencode" }

    // when
    const result = await migrate_run(deps, input)

    // then
    expect(result.ok).toBe(true)
    expect(result.exitCode).toBe(0)
    expect(result.status).toBe("done")
    expect(result.completedSteps).toEqual([
      "probe-target",
      "capture-handoff",
      "stage-target",
      "deliver-handoff",
      "move-inbox-marker",
      "verify-target",
    ])
    expect(result.movedMarker).toBe(true)
    expect(inbox.moveCount).toBe(1)
    expect(inbox.entries.every((entry) => entry["kind"] === "opencode")).toBe(true)
    expect(fake.deliverCalls.map((call) => call.step)).toEqual(["capture-handoff", "stage-target", "deliver-handoff"])

    const records = readMigrateJournal(deps, "lane-a")
    expect(records.map((record) => record.type)).toEqual([
      "plan",
      "start",
      "step",
      "step",
      "step",
      "step",
      "step",
      "step",
      "done",
    ])
    expect(records.filter((record) => record.type === "step").map((record) => record.status)).toEqual([
      "done",
      "done",
      "done",
      "done",
      "done",
      "done",
    ])
    expect(records[0]?.steps?.map((step) => step.step)).toEqual(result.completedSteps)
    expect(existsSync(join(journalDir, "lane-a.jsonl"))).toBe(true)
    expect(journalText(join(journalDir, "lane-a.jsonl"))).toContain('"type":"plan"')
  })

  test("#given a deliver failure mid-run #when migrate_run then rollback run #then exit 3 at the failing step and inverses replay in reverse order", async () => {
    // given
    const fake = makeFakeLanePort({ failOnStep: "deliver-handoff" })
    const inbox = makeFakeInboxPort()
    const deps = makeDeps({ lanePort: fake.port, inboxPort: inbox.port })
    const input = { laneKey: "lane-b", from: "herdr", to: "hc" }

    // when
    const result = await migrate_run(deps, input)

    // then
    expect(result.ok).toBe(false)
    expect(result.exitCode).toBe(3)
    expect(result.status).toBe("failed")
    expect(result.failedStep).toBe("deliver-handoff")
    expect(result.completedSteps).toEqual(["probe-target", "capture-handoff", "stage-target"])
    expect(result.error).toContain("deliver exploded at deliver-handoff")

    const recordsAfterFail = readMigrateJournal(deps, "lane-b")
    const last = recordsAfterFail[recordsAfterFail.length - 1]
    expect(last?.type).toBe("fail")
    expect(last?.step).toBe("deliver-handoff")

    // when (rollback)
    const rolled = await rollback(deps, { laneKey: "lane-b" })

    // then
    expect(rolled.ok).toBe(true)
    expect(rolled.exitCode).toBe(0)
    expect(rolled.status).toBe("rolled-back")
    expect(rolled.rolledBack).toEqual(["unstage-target", "discard-handoff"])
    expect(fake.rollbackCalls.map((call) => call.step)).toEqual(["unstage-target", "discard-handoff"])
    expect(fake.rollbackCalls.every((call) => call.rollback === true)).toBe(true)

    const recordsAfterRollback = readMigrateJournal(deps, "lane-b")
    const rollbackRecords = recordsAfterRollback.filter((record) => record.type === "rollback")
    expect(rollbackRecords.map((record) => record.inverse)).toEqual(["unstage-target", "discard-handoff"])
    expect(rollbackRecords.every((record) => record.targetRunId === result.runId)).toBe(true)
  })

  test("#given two happy runs against the same journal #when the second run executes #then the forward marker moves exactly once", async () => {
    // given
    const fake = makeFakeLanePort()
    const inbox = makeFakeInboxPort()
    const deps = makeDeps({ lanePort: fake.port, inboxPort: inbox.port })
    const input = { laneKey: "lane-c", from: "herdr", to: "opencode" }

    // when
    const first = await migrate_run(deps, input)
    const second = await migrate_run(deps, input)

    // then
    expect(first.ok).toBe(true)
    expect(second.ok).toBe(true)
    expect(second.exitCode).toBe(0)
    expect(inbox.moveCount).toBe(1)
    const secondOutcomes = second.stepOutcomes.filter((outcome) => outcome.step === "move-inbox-marker")
    expect(secondOutcomes).toEqual([
      expect.objectContaining({ status: "skipped" }),
    ])
    const records = readMigrateJournal(deps, "lane-c")
    const markerSteps = records.filter(
      (record: MigrateJournalRecord) => record.type === "step" && record.step === "move-inbox-marker",
    )
    expect(markerSteps.map((record) => record.status)).toEqual(["done", "skipped"])
  })

  test("#given an async probe reporting the target unavailable #when migrate_run runs #then deferred exit 3 and no deliver calls", async () => {
    // given
    const fake = makeFakeLanePort({ available: false })
    const inbox = makeFakeInboxPort()
    const deps = makeDeps({ lanePort: fake.port, inboxPort: inbox.port })
    const input = { laneKey: "lane-d", from: "opencode", to: "hc" }

    // when
    const result = await migrate_run(deps, input)

    // then
    expect(result.ok).toBe(false)
    expect(result.exitCode).toBe(3)
    expect(result.status).toBe("deferred")
    expect(result.deferredStep).toBe("probe-target")
    expect(fake.deliverCalls).toHaveLength(0)
    expect(inbox.moveCount).toBe(0)
  })

  test("#given the same source and target kind #when migrate_run runs #then skipped exit 0 and no port delivery", async () => {
    // given
    const fake = makeFakeLanePort()
    const deps = makeDeps({ lanePort: fake.port })
    const input = { laneKey: "lane-e", from: "hc", to: "hc" }

    // when
    const result = await migrate_run(deps, input)

    // then
    expect(result.ok).toBe(true)
    expect(result.exitCode).toBe(0)
    expect(result.status).toBe("skipped")
    expect(result.completedSteps).toEqual([])
    expect(fake.deliverCalls).toHaveLength(0)
  })

  test("#given an invalid kind #when migrate_run runs #then usage exit 64 without executing steps", async () => {
    // given
    const fake = makeFakeLanePort()
    const deps = makeDeps({ lanePort: fake.port })
    const input = { laneKey: "lane-f", from: "herdr", to: "bogus" }

    // when
    const result = await migrate_run(deps, input)

    // then
    expect(result.ok).toBe(false)
    expect(result.exitCode).toBe(64)
    expect(result.status).toBe("usage")
    expect(fake.deliverCalls).toHaveLength(0)
  })

  test("#given no journal #when rollback runs #then nothing-to-rollback exit 0 with no port calls", async () => {
    // given
    const fake = makeFakeLanePort()
    const deps = makeDeps({ lanePort: fake.port })

    // when
    const result = await rollback(deps, { laneKey: "lane-ghost" })

    // then
    expect(result.ok).toBe(true)
    expect(result.exitCode).toBe(0)
    expect(result.status).toBe("nothing-to-rollback")
    expect(result.rolledBack).toEqual([])
    expect(fake.rollbackCalls).toHaveLength(0)
  })

  test("#given a marker failure after the inbox move #when rollback runs #then the marker inverse restores the inbox first", async () => {
    // given: verify-target probe reports gone after delivery, so the run fails after the marker moved.
    const fake = makeFakeLanePort()
    let probeCount = 0
    fake.port.probe = async (input) => {
      probeCount += 1
      fake.probeCalls.push({ laneKey: input.laneKey, kind: input.kind })
      return probeCount === 1 ? { available: true, probe: "idle" } : { probe: "gone" }
    }
    const inbox = makeFakeInboxPort()
    const deps = makeDeps({ lanePort: fake.port, inboxPort: inbox.port })
    const input = { laneKey: "lane-h", from: "herdr", to: "opencode" }

    // when
    const result = await migrate_run(deps, input)

    // then
    expect(result.status).toBe("failed")
    expect(result.failedStep).toBe("verify-target")
    expect(result.movedMarker).toBe(true)
    expect(inbox.moveCount).toBe(1)

    // when (rollback)
    const rolled = await rollback(deps, { laneKey: "lane-h" })

    // then
    expect(rolled.ok).toBe(true)
    expect(rolled.rolledBack).toEqual([
      "restore-inbox-marker",
      "retract-handoff",
      "unstage-target",
      "discard-handoff",
    ])
    expect(inbox.restoreCount).toBe(1)
    expect(inbox.entries.every((entry) => entry["kind"] === "herdr")).toBe(true)
  })
})

describe("migrate CLI", () => {
  let rootDir = ""
  let journalDir = ""

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), "omo-port-migrate-cli-"))
    journalDir = join(rootDir, "dori", "migrations")
  })

  afterEach(() => {
    rmSync(rootDir, { recursive: true, force: true })
  })

  test("#given injected lane resolution and a dry-run #when runMigrateCli runs #then exit 0 with a plan transcript", async () => {
    // given
    const deps = {
      resolveLaneKind: () => "herdr",
      targetAvailable: () => true,
    }
    const argv = ["migrate", "--dry-run", "--lane", "lane-a", "--to", "opencode"]

    // when
    const result = await runMigrateCli(argv, deps)

    // then
    expect(result.code).toBe(0)
    expect(result.lines[0]).toContain("(dry-run)")
    expect(result.lines[0]).toContain("herdr -> opencode")
    const planLines = result.lines.filter((line) => line.startsWith("plan:"))
    expect(planLines).toHaveLength(6)
    expect(planLines[0]).toContain("probe-target")
    expect(planLines[4]).toContain("move-inbox-marker")
    expect(result.lines.some((line) => line.startsWith("skip:"))).toBe(false)
    expect(result.lines.some((line) => line.startsWith("defer:"))).toBe(false)
  })

  test("#given a same-kind dry-run #when runMigrateCli runs #then exit 0 with a skip line", async () => {
    // given
    const deps = { resolveLaneKind: () => "hc" }
    const argv = ["--dry-run", "--lane", "lane-a", "--to", "hc"]

    // when
    const result = await runMigrateCli(argv, deps)

    // then
    expect(result.code).toBe(0)
    expect(result.lines.some((line) => line.startsWith("skip:"))).toBe(true)
  })

  test("#given an unavailable target dry-run #when runMigrateCli runs #then exit 0 with a defer line", async () => {
    // given
    const deps = {
      resolveLaneKind: () => "opencode",
      targetAvailable: () => false,
    }
    const argv = ["--dry-run", "--lane", "lane-a", "--to", "hc"]

    // when
    const result = await runMigrateCli(argv, deps)

    // then
    expect(result.code).toBe(0)
    expect(result.lines.some((line) => line.startsWith("defer:"))).toBe(true)
  })

  test("#given a missing lane flag #when runMigrateCli runs #then usage exit 64", async () => {
    // given
    const argv = ["--dry-run", "--to", "hc"]

    // when
    const result = await runMigrateCli(argv, {})

    // then
    expect(result.code).toBe(64)
    expect(result.lines.join("\n")).toContain("usage: omo-port migrate")
    expect(result.lines.join("\n")).toContain("--lane <key> is required")
  })

  test("#given a missing to flag #when runMigrateCli runs #then usage exit 64", async () => {
    // given
    const argv = ["--dry-run", "--lane", "lane-a"]

    // when
    const result = await runMigrateCli(argv, {})

    // then
    expect(result.code).toBe(64)
    expect(result.lines.join("\n")).toContain("--to <kind> is required")
  })

  test("#given an invalid to kind #when runMigrateCli runs #then usage exit 64 naming valid kinds", async () => {
    // given
    const argv = ["--dry-run", "--lane", "lane-a", "--to", "tmux"]

    // when
    const result = await runMigrateCli(argv, {})

    // then
    expect(result.code).toBe(64)
    expect(result.lines.join("\n")).toContain("herdr, hc, opencode")
  })

  test("#given no resolver and no --from #when runMigrateCli runs #then an honest lane-not-found exit 3", async () => {
    // given
    const argv = ["--lane", "ghost", "--to", "hc"]

    // when
    const result = await runMigrateCli(argv, {})

    // then
    expect(result.code).toBe(3)
    expect(result.lines.join("\n")).toContain('lane not found: "ghost"')
  })

  test("#given an injected lane port and journal dir #when runMigrateCli runs without dry-run #then exit 0, done lines, and a journal on disk", async () => {
    // given
    const fake = makeFakeLanePort()
    const inbox = makeFakeInboxPort()
    const deps = {
      resolveLaneKind: () => "herdr",
      lanePort: fake.port,
      inboxPort: inbox.port,
      journalDir,
    }
    const argv = ["--lane", "lane-a", "--to", "opencode"]

    // when
    const result = await runMigrateCli(argv, deps)

    // then
    expect(result.code).toBe(0)
    expect(result.lines.some((line) => line.startsWith("done: deliver-handoff"))).toBe(true)
    expect(result.lines[result.lines.length - 1]).toContain("migrate: done")
    expect(existsSync(join(journalDir, "lane-a.jsonl"))).toBe(true)
    expect(inbox.moveCount).toBe(1)
  })

  test("#given a mid-run failure through the CLI #when runMigrateCli runs #then exit 3 with failed-step and rollback lines", async () => {
    // given
    const fake = makeFakeLanePort({ failOnStep: "stage-target" })
    const deps = {
      resolveLaneKind: () => "herdr",
      lanePort: fake.port,
      journalDir,
    }
    const argv = ["--lane", "lane-a", "--to", "hc"]

    // when
    const result = await runMigrateCli(argv, deps)

    // then
    expect(result.code).toBe(3)
    const out = result.lines.join("\n")
    expect(out).toContain("migrate failed at step stage-target")
    expect(out).toContain("rollback needed")
  })
})
