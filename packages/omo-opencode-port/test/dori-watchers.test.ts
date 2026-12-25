// given / when / then
import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { ToolContext, V1ToolDefinition } from "../src/kernel/host-types.ts"
import type { FeatureContext } from "../src/kernel/micro-feature.ts"
import { acquireLoopLock } from "../src/kernel/dori-helpers.ts"
import {
  canLaunch,
  createDoriWatchersFeature,
  DORI_WATCHERS_TOOLS,
  dutyTick,
  freshnessSweep,
  hourlyTick,
  type CanLaunchInput,
  type DutyTickResult,
  type DoriTickDeps,
  type GhRunner,
  type GuardResult,
  type HourlyPorts,
  type HourlyTickResult,
} from "../src/features/dori-watchers.ts"
import { addBacklog, listBacklog } from "../src/features/dori-backlog.ts"
import {
  appendReport,
  createLane,
  enqueueInbox,
  getLane,
  listInbox,
  readReports,
  updateLane,
  type LaneRecord,
} from "../src/features/dori-lane-store.ts"

// 2026-12-13T00:00:00.000Z
const T0 = Date.UTC(2026, 11, 13, 0, 0, 0)
const MIN = 60_000

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function makeFeatureContext(agentDir: string): FeatureContext {
  return {
    log: () => {},
    location: { directory: "/tmp", worktree: "/tmp" },
    options: {},
    config: {},
    client: { session: { prompt: async () => null, promptAsync: async () => null, messages: async () => null, abort: async () => null } },
    storage: { get: async () => undefined, set: async () => {}, delete: async () => {} },
    paths: { agentDir, dataDir: join(agentDir, "data"), projectDir: "/tmp" },
    injector: { inject: async () => ({ status: "dispatched" as const }), isActive: async () => false },
    services: new Map<string, unknown>(),
    deferStartupWork: () => {},
  }
}

function makeToolCtx(): ToolContext {
  return { sessionID: "ses-test", agent: "main", ask: async () => undefined, abort: () => {} }
}

interface Setup {
  agentDir: string
  dataDir: string
  doriDir: string
  ctx: FeatureContext
  tools: Record<string, V1ToolDefinition>
  ticks: {
    dutyTick(deps?: DoriTickDeps): Promise<DutyTickResult>
    hourlyTick(deps?: DoriTickDeps): Promise<HourlyTickResult>
    freshnessSweep(deps?: DoriTickDeps): Promise<{ stale: string[]; probesAvailable: boolean }>
  }
  guard: { canLaunch(input?: CanLaunchInput): GuardResult }
  setNow(ms: number): void
}

async function setupWatcher(deps: Parameters<typeof createDoriWatchersFeature>[0] = {}): Promise<Setup> {
  const agentDir = makeTempDir("omo-dori-watchers-")
  let nowMs = T0
  const feature = createDoriWatchersFeature({ now: () => nowMs, ...deps })
  const ctx = makeFeatureContext(agentDir)
  const registration = await feature.init(ctx)
  const guard = ctx.services.get("dori-watchers.guard") as Setup["guard"]
  const ticks = ctx.services.get("dori-watchers.ticks") as Setup["ticks"]
  return {
    agentDir,
    dataDir: join(agentDir, "data"),
    doriDir: join(agentDir, "data", "dori"),
    ctx,
    tools: registration.tools as Record<string, V1ToolDefinition>,
    ticks,
    guard,
    setNow: (ms: number) => {
      nowMs = ms
    },
  }
}

function seedLane(
  doriDir: string,
  input: {
    key: string
    status?: LaneRecord["status"]
    sessionID?: string
    at?: number
    nudgeCount?: number
    lastReportAt?: number
  },
): LaneRecord {
  const at = input.at ?? T0
  const lane = createLane(
    doriDir,
    {
      key: input.key,
      placement: "web",
      status: input.status ?? "working",
      ...(input.sessionID !== undefined ? { sessionID: input.sessionID } : {}),
    },
    { now: at },
  )
  const patch: Parameters<typeof updateLane>[2] = { lastActivityAt: at }
  if (input.nudgeCount !== undefined) patch.nudgeCount = input.nudgeCount
  if (input.lastReportAt !== undefined) patch.lastReportAt = input.lastReportAt
  return updateLane(doriDir, input.key, patch, { now: at }) ?? lane
}

describe("dori-watchers registration", () => {
  test("#given the factory #when inspected #then it provides duty-loop, hourly-loop, backlog and claims seven tools", () => {
    // given / when
    const feature = createDoriWatchersFeature()
    // then
    expect(feature.name).toBe("dori-watchers")
    expect(feature.apiVersion).toBe(1)
    expect(feature.provides).toEqual(["duty-loop", "hourly-loop", "backlog"])
    expect(feature.requires).toEqual(["lane-registry", "session-runtime"])
    expect(feature.claims?.tools).toEqual([...DORI_WATCHERS_TOOLS])
    expect(DORI_WATCHERS_TOOLS).toEqual([
      "backlog_add",
      "backlog_list",
      "backlog_import",
      "duty_status",
      "duty_stop",
      "duty_resume",
      "loop_status",
    ])
  })

  test("#given init #when services are read #then guard holds canLaunch, the bare predicate is aliased, and ticks hold three fns", async () => {
    // given
    const setup = await setupWatcher()
    // when / then
    expect(typeof setup.guard.canLaunch).toBe("function")
    expect(typeof setup.ctx.services.get("dori-watchers.can-launch")).toBe("function")
    expect(typeof setup.ticks.dutyTick).toBe("function")
    expect(typeof setup.ticks.hourlyTick).toBe("function")
    expect(typeof setup.ticks.freshnessSweep).toBe("function")
    expect(Object.keys(setup.tools)).toEqual([...DORI_WATCHERS_TOOLS])
  })
})

describe("canLaunch host guard", () => {
  const healthy = { loadavg: 1, memFree: 0.5, diskFree: 100, cpuCount: 4 }
  const cases: Array<{
    label: string
    probes: Parameters<typeof canLaunch>[1]
    allowed: boolean
    reasonPart?: string
  }> = [
    { label: "healthy probes allow", probes: healthy, allowed: true },
    { label: "load breach blocks", probes: { ...healthy, loadavg: 100 }, allowed: false, reasonPart: "loadavg1m" },
    { label: "mem breach blocks", probes: { ...healthy, memFree: 0.01 }, allowed: false, reasonPart: "memAvailable" },
    { label: "disk breach blocks", probes: { ...healthy, diskFree: 0.1 }, allowed: false, reasonPart: "disk free" },
    {
      label: "absent probes allow labelled",
      probes: { loadavg: () => undefined, memFree: () => undefined, diskFree: () => undefined, cpuCount: 4 },
      allowed: true,
      reasonPart: "probes unavailable",
    },
    {
      label: "throwing probes allow labelled",
      probes: {
        loadavg: () => {
          throw new Error("no /proc/loadavg")
        },
        memFree: 0.5,
        diskFree: 100,
        cpuCount: 4,
      },
      allowed: true,
      reasonPart: "probes unavailable",
    },
    { label: "null probes allow labelled", probes: null, allowed: true, reasonPart: "probes unavailable" },
  ]

  test("#given the canLaunch table #when canLaunch runs #then breaches block and absent probes allow labelled, never fake-block", () => {
    // given / when / then
    for (const row of cases) {
      const result = canLaunch({ key: "lane-a", placement: "web" }, row.probes)
      expect(result.allowed, row.label).toBe(row.allowed)
      if (row.reasonPart !== undefined) {
        expect(result.reasons.some((reason) => reason.includes(row.reasonPart as string)), row.label).toBe(true)
      }
    }
  })

  test("#given factory-injected breaching probes #when the guard service canLaunch runs with one arg #then it refuses (dori-lanes call shape)", async () => {
    // given
    const setup = await setupWatcher({ probes: { ...healthy, loadavg: 999 } })
    // when
    const result = setup.guard.canLaunch({ key: "lane-a", placement: "web", goal: "ship it" })
    const bare = setup.ctx.services.get("dori-watchers.can-launch") as (input?: CanLaunchInput) => GuardResult
    // then
    expect(result.allowed).toBe(false)
    expect(bare({ key: "lane-b", placement: "web" }).allowed).toBe(false)
  })
})

describe("dutyTick nudge schedule", () => {
  test("#given a waiting lane #when ticks run at 9, 10, 20, 40, 41 minutes #then nudge1, nudge2, escalate fire once each on schedule", async () => {
    // given
    const setup = await setupWatcher()
    seedLane(setup.doriDir, { key: "wait-lane", status: "waiting", at: T0, lastReportAt: T0 })

    // when / then: 9min, nothing due
    setup.setNow(T0 + 9 * MIN)
    const at9 = await setup.ticks.dutyTick()
    expect(at9.nudged).toEqual([])
    expect(getLane(setup.doriDir, "wait-lane")?.nudgeCount).toBe(0)

    // when / then: 10min, first nudge
    setup.setNow(T0 + 10 * MIN)
    const at10 = await setup.ticks.dutyTick()
    expect(at10.nudged).toEqual(["wait-lane"])
    expect(at10.escalated).toEqual([])
    expect(getLane(setup.doriDir, "wait-lane")?.nudgeCount).toBe(1)
    expect(listInbox(setup.doriDir, "wait-lane", { state: "queued" })).toHaveLength(1)

    // when / then: 20min, second nudge (the first nudge flushed as a batch)
    setup.setNow(T0 + 20 * MIN)
    const at20 = await setup.ticks.dutyTick()
    expect(at20.nudged).toEqual(["wait-lane"])
    expect(getLane(setup.doriDir, "wait-lane")?.nudgeCount).toBe(2)

    // when / then: 40min, escalation latches the count at 3 with a lead entry
    setup.setNow(T0 + 40 * MIN)
    const at40 = await setup.ticks.dutyTick()
    expect(at40.escalated).toEqual(["wait-lane"])
    const lane40 = getLane(setup.doriDir, "wait-lane")
    expect(lane40?.nudgeCount).toBe(3)
    // duty-written entries must not reset the lane waiting clock
    expect(lane40?.lastActivityAt).toBe(T0)
    const leadEntries = listInbox(setup.doriDir, "lead")
    expect(leadEntries.some((entry) => entry.text.includes("[ESCALATION]"))).toBe(true)
    expect(readReports(setup.doriDir, "wait-lane").filter((entry) => entry.kind === "escalation")).toHaveLength(1)

    // when / then: 41min, no repeat escalation or nudge
    setup.setNow(T0 + 41 * MIN)
    const at41 = await setup.ticks.dutyTick()
    expect(at41.nudged).toEqual([])
    expect(at41.escalated).toEqual([])
    expect(readReports(setup.doriDir, "wait-lane").filter((entry) => entry.kind === "escalation")).toHaveLength(1)
  })

  test("#given a waiting lane #when a lane report lands #then appendReport resets nudges and the schedule restarts from the report", async () => {
    // given
    const setup = await setupWatcher()
    seedLane(setup.doriDir, { key: "wait-two", status: "waiting", at: T0, lastReportAt: T0, nudgeCount: 2 })
    appendReport(setup.doriDir, "wait-two", { text: "still working on it", kind: "report" }, { now: T0 + 25 * MIN })
    expect(getLane(setup.doriDir, "wait-two")?.nudgeCount).toBe(0)
    // when
    setup.setNow(T0 + 34 * MIN)
    const tick = await setup.ticks.dutyTick()
    // then: 9 minutes since the report, so no nudge is due yet
    expect(tick.nudged).toEqual([])
    expect(getLane(setup.doriDir, "wait-two")?.nudgeCount).toBe(0)
  })
})

describe("dutyTick stuck and lost", () => {
  test("#given a silent working lane #when ticks run twice in one stall #then [STUCK] lands once, and a new report re-arms it", async () => {
    // given
    const setup = await setupWatcher()
    seedLane(setup.doriDir, { key: "stall-lane", status: "working", at: T0, lastReportAt: T0 })

    // when
    setup.setNow(T0 + 31 * MIN)
    const first = await setup.ticks.dutyTick()
    // then
    expect(first.stuck).toEqual(["stall-lane"])
    expect(readReports(setup.doriDir, "stall-lane").filter((entry) => entry.text.includes("[STUCK]"))).toHaveLength(1)
    // the duty mark must not move the lane activity clock
    expect(getLane(setup.doriDir, "stall-lane")?.lastActivityAt).toBe(T0)
    expect(existsSync(join(setup.doriDir, "watches", "stuck.json"))).toBe(true)

    // when: second tick, same stall signature
    setup.setNow(T0 + 32 * MIN)
    const second = await setup.ticks.dutyTick()
    // then
    expect(second.stuck).toEqual([])
    expect(readReports(setup.doriDir, "stall-lane").filter((entry) => entry.text.includes("[STUCK]"))).toHaveLength(1)

    // when: the lane reports, then stalls again for a full interval
    appendReport(setup.doriDir, "stall-lane", { text: "back alive", kind: "report" }, { now: T0 + 32 * MIN })
    setup.setNow(T0 + 63 * MIN)
    const third = await setup.ticks.dutyTick()
    // then
    expect(third.stuck).toEqual(["stall-lane"])
    expect(readReports(setup.doriDir, "stall-lane").filter((entry) => entry.text.includes("[STUCK]"))).toHaveLength(2)
  })

  test("#given silent working, waiting, and probe-gone lanes #when one tick runs #then lost latches for working and probe-gone only, waiting is exempt", async () => {
    // given
    const agentDir = makeTempDir("omo-dori-watchers-")
    const dataDir = join(agentDir, "data")
    const doriDir = join(dataDir, "dori")
    seedLane(doriDir, { key: "silent-lane", status: "working", at: T0 })
    seedLane(doriDir, { key: "patient-lane", status: "waiting", at: T0 })
    seedLane(doriDir, { key: "ghost-lane", status: "working", sessionID: "ses-gone", at: T0 + 60 * MIN })
    const runtimePort = {
      probe: async (input: { sessionID: string }) =>
        input.sessionID === "ses-gone" ? { ok: true, probe: "gone" } : { ok: true, probe: "working" },
    }
    // when
    const result = await dutyTick({ dataDir, now: T0 + 61 * MIN, runtimePort })
    // then
    expect([...result.lost].sort()).toEqual(["ghost-lane", "silent-lane"])
    expect(getLane(doriDir, "silent-lane")?.status).toBe("lost")
    expect(getLane(doriDir, "ghost-lane")?.status).toBe("lost")
    expect(getLane(doriDir, "patient-lane")?.status).toBe("waiting")
    expect(result.actions).toContainEqual(expect.objectContaining({ type: "lost", key: "silent-lane", reason: "silence" }))
    expect(result.actions).toContainEqual(expect.objectContaining({ type: "lost", key: "ghost-lane", reason: "probe-gone" }))

    // when: a second tick proves the latch does not flap or repeat
    const again = await dutyTick({ dataDir, now: T0 + 62 * MIN, runtimePort })
    // then
    expect(again.lost).toEqual([])
    expect(getLane(doriDir, "silent-lane")?.status).toBe("lost")
  })
})

describe("dutyTick flush and kill switch", () => {
  test("#given queued entries across refs and one held entry #when duty ticks #then batches ack per ref and held stays queued out", async () => {
    // given
    const setup = await setupWatcher()
    seedLane(setup.doriDir, { key: "flush-one", status: "working", at: T0 })
    seedLane(setup.doriDir, { key: "flush-two", status: "working", at: T0 })
    enqueueInbox(setup.doriDir, "flush-one", { text: "first", at: T0 + 1 }, { now: T0 + 1 })
    enqueueInbox(setup.doriDir, "flush-one", { text: "second", at: T0 + 2 }, { now: T0 + 2 })
    enqueueInbox(setup.doriDir, "flush-two", { text: "only", at: T0 + 3 }, { now: T0 + 3 })
    enqueueInbox(setup.doriDir, "flush-one", { text: "held tight", at: T0 + 4, state: "held" }, { now: T0 + 4 })

    // when
    setup.setNow(T0 + 5 * MIN)
    const result = await setup.ticks.dutyTick()
    // then
    expect(result.flushed).toEqual([
      { ref: "flush-one", count: 2, entryIds: expect.any(Array) },
      { ref: "flush-two", count: 1, entryIds: expect.any(Array) },
    ])
    expect(listInbox(setup.doriDir, "flush-one", { state: "queued" })).toHaveLength(0)
    expect(listInbox(setup.doriDir, "flush-one", { state: "delivered" })).toHaveLength(2)
    expect(listInbox(setup.doriDir, "flush-one", { state: "held" })).toHaveLength(1)
    expect(listInbox(setup.doriDir, "flush-two", { state: "delivered" })).toHaveLength(1)

    // when: flushing again finds nothing queued
    const again = await setup.ticks.dutyTick()
    // then
    expect(again.flushed).toEqual([])
  })

  test("#given the stop file present #when duty ticks #then stopped:true with no actions and the inbox untouched", async () => {
    // given
    const setup = await setupWatcher()
    seedLane(setup.doriDir, { key: "stop-lane", status: "waiting", at: T0 })
    enqueueInbox(setup.doriDir, "stop-lane", { text: "do not flush me", at: T0 + 1 }, { now: T0 + 1 })
    const stopped = (await setup.tools["duty_stop"]!.execute({ reason: "maintenance window" }, makeToolCtx())) as Record<string, unknown>
    expect(stopped.ok).toBe(true)

    // when
    setup.setNow(T0 + 30 * MIN)
    const result = await setup.ticks.dutyTick()
    // then
    expect(result.stopped).toBe(true)
    expect(result.actions).toEqual([])
    expect(result.nudged).toEqual([])
    expect(listInbox(setup.doriDir, "stop-lane", { state: "queued" })).toHaveLength(1)
    expect(getLane(setup.doriDir, "stop-lane")?.nudgeCount).toBe(0)
  })

  test("#given a live loop lock holder #when duty ticks #then it skips and reports the holder without touching the inbox", async () => {
    // given
    const setup = await setupWatcher()
    seedLane(setup.doriDir, { key: "lock-lane", status: "working", at: T0 })
    enqueueInbox(setup.doriDir, "lock-lane", { text: "queued while locked", at: T0 + 1 }, { now: T0 + 1 })
    const holder = acquireLoopLock(join(setup.doriDir, "loop", "lock.json"), { staleMs: 60 * MIN, now: () => T0 })
    try {
      // when
      setup.setNow(T0 + MIN)
      const result = await setup.ticks.dutyTick()
      // then
      expect(result.skipped).toBe(true)
      expect(result.lockedBy?.pid).toBe(holder.holder.pid)
      expect(result.actions).toEqual([])
      expect(listInbox(setup.doriDir, "lock-lane", { state: "queued" })).toHaveLength(1)
    } finally {
      holder.release()
    }
  })
})

describe("freshnessSweep", () => {
  test("#given working and waiting lanes with gone sessions #when the sweep runs #then only working stale keys report and nothing mutates", async () => {
    // given
    const setup = await setupWatcher({
      runtimePort: {
        probe: async (input: { sessionID: string }) =>
          input.sessionID.startsWith("ses-gone") ? { ok: true, probe: "gone" } : { ok: true, probe: "working" },
      },
    })
    seedLane(setup.doriDir, { key: "stale-lane", status: "working", sessionID: "ses-gone-1", at: T0 })
    seedLane(setup.doriDir, { key: "fine-lane", status: "working", sessionID: "ses-ok-1", at: T0 })
    seedLane(setup.doriDir, { key: "calm-lane", status: "waiting", sessionID: "ses-gone-2", at: T0 })

    // when
    const sweep = await setup.ticks.freshnessSweep({ now: T0 + MIN })
    // then
    expect(sweep.stale).toEqual(["stale-lane"])
    expect(sweep.probesAvailable).toBe(true)
    expect(getLane(setup.doriDir, "stale-lane")?.status).toBe("working")

    // when: no runtime port at all, the sweep reports nothing stale, labelled
    const agentDir = makeTempDir("omo-dori-watchers-")
    const dataDir = join(agentDir, "data")
    seedLane(join(dataDir, "dori"), { key: "blind-lane", status: "working", sessionID: "ses-x", at: T0 })
    const blind = await freshnessSweep({ dataDir, now: T0 + MIN })
    // then
    expect(blind.stale).toEqual([])
    expect(blind.probesAvailable).toBe(false)
  })
})

describe("backlog tools", () => {
  test("#given backlog_add and backlog_list tools #when they run #then items round-trip through the store with the needsPlacement bucket", async () => {
    // given
    const setup = await setupWatcher()
    // when
    const added = (await setup.tools["backlog_add"]!.execute(
      { title: "Vault work", body: "secret notes", placement: "app:vault" },
      makeToolCtx(),
    )) as Record<string, unknown>
    const unplaced = (await setup.tools["backlog_add"]!.execute({ title: "Mystery work" }, makeToolCtx())) as Record<string, unknown>
    const refused = (await setup.tools["backlog_add"]!.execute({}, makeToolCtx())) as Record<string, unknown>
    // then
    expect(added.ok).toBe(true)
    const item = added["item"] as { placement: string; status: string }
    expect(item.placement).toBe("app:vault")
    expect(item.status).toBe("candidate")
    const unplacedItem = unplaced["item"] as { placement: string; id: string }
    expect(unplacedItem.placement).toBe("none")
    expect(refused.ok).toBe(false)
    expect(refused["code"]).toBe("title_required")

    // when
    const all = (await setup.tools["backlog_list"]!.execute({}, makeToolCtx())) as Record<string, unknown>
    const needs = (await setup.tools["backlog_list"]!.execute(
      { needsPlacementOnly: true },
      makeToolCtx(),
    )) as Record<string, unknown>
    // then
    expect((all["items"] as unknown[]).length).toBe(2)
    expect((all["needsPlacement"] as Array<{ id: string }>).map((entry) => entry.id)).toEqual([unplacedItem.id])
    expect((needs["items"] as Array<{ id: string }>).map((entry) => entry.id)).toEqual([unplacedItem.id])
    expect(listBacklog(setup.doriDir).items).toHaveLength(2)
  })

  test("#given a fake gh runner #when backlog_import runs with a limit #then argv is exact, issues import, and placement gaps bucket", async () => {
    // given
    const calls: string[][] = []
    const ghRunner: GhRunner = (argv) => {
      calls.push([...argv])
      return {
        status: 0,
        stdout: JSON.stringify([
          { number: 12, title: "Placed issue", body: "detail\nPlacement: web\n" },
          { number: 13, title: "Unplaced issue", body: "no placement line" },
          { number: "oops", title: "Malformed" },
        ]),
      }
    }
    const setup = await setupWatcher({ ghRunner })
    // when
    const result = (await setup.tools["backlog_import"]!.execute({ limit: 5 }, makeToolCtx())) as Record<string, unknown>
    // then
    expect(calls).toEqual([["issue", "list", "--json", "number,title,body", "--limit", "5"]])
    expect(result.ok).toBe(true)
    expect(result["counts"]).toEqual({ added: 2, skippedExisting: 0, needsPlacement: 1, skippedMalformed: 1 })
    const needs = result["needsPlacement"] as Array<{ source?: { number?: number } }>
    expect(needs.map((entry) => entry.source?.number)).toEqual([13])
    expect(listBacklog(setup.doriDir).items).toHaveLength(2)

    // when: importing again dedupes by issue number
    const again = (await setup.tools["backlog_import"]!.execute({ limit: 5 }, makeToolCtx())) as Record<string, unknown>
    // then
    expect(again["counts"]).toEqual({ added: 0, skippedExisting: 2, needsPlacement: 1, skippedMalformed: 1 })
  })

  test("#given gh missing from PATH #when backlog_import runs #then it refuses naming gh and imports nothing", async () => {
    // given
    const ghRunner: GhRunner = () => ({ status: null, stdout: "", stderr: "", error: new Error("spawnSync gh ENOENT") })
    const setup = await setupWatcher({ ghRunner })
    // when
    const result = (await setup.tools["backlog_import"]!.execute({ limit: 3 }, makeToolCtx())) as Record<string, unknown>
    // then
    expect(result.ok).toBe(false)
    expect(String(result["error"])).toContain("gh")
    expect(result["code"]).toBe("gh_unavailable")
    expect(listBacklog(setup.doriDir).items).toEqual([])

    // given: gh present but exiting nonzero also refuses as data
    const failing = await setupWatcher({ ghRunner: () => ({ status: 1, stdout: "", stderr: "not logged in" }) })
    // when
    const failed = (await failing.tools["backlog_import"]!.execute({}, makeToolCtx())) as Record<string, unknown>
    // then
    expect(failed.ok).toBe(false)
    expect(failed["code"]).toBe("gh_failed")
    expect(String(failed["error"])).toContain("not logged in")
  })
})

describe("hourlyTick", () => {
  test("#given a live loop holder #when hourly ticks #then skipped:true with lockedBy and no run record", async () => {
    // given
    const setup = await setupWatcher()
    const holder = acquireLoopLock(join(setup.doriDir, "loop", "lock.json"), { staleMs: 60 * MIN, now: () => T0 })
    try {
      // when
      const result = await setup.ticks.hourlyTick({ now: T0 })
      // then
      expect(result.skipped).toBe(true)
      expect(result.lockedBy?.token).toBe(holder.holder.token)
      expect(existsSync(join(setup.doriDir, "loop", "runs"))).toBe(false)
    } finally {
      holder.release()
    }
    // when: after release the tick runs and writes a record
    const after = await setup.ticks.hourlyTick({ now: T0 })
    // then
    expect(after.skipped).toBe(false)
    expect(after.runPath !== undefined && existsSync(after.runPath)).toBe(true)
  })

  test("#given one injected stage port and an old undecided backlog item #when hourly ticks #then stages label skipped honestly, askDue fires, and the record persists", async () => {
    // given
    const ports: HourlyPorts = {
      sync: async () => ({ detail: "synced 3 lanes", counts: { synced: 3 } }),
    }
    const setup = await setupWatcher({ hourlyPorts: ports })
    addBacklog(setup.doriDir, { title: "Old undecided", placement: "web" }, { now: T0 - 7 * 60 * MIN })
    addBacklog(setup.doriDir, { title: "Fresh undecided", placement: "web" }, { now: T0 - MIN })

    // when
    const result = await setup.ticks.hourlyTick({ now: T0 })
    // then
    expect(result.skipped).toBe(false)
    const byName = new Map(result.stages.map((stage) => [stage.name, stage]))
    expect(byName.get("sync")).toMatchObject({ status: "ok", detail: "synced 3 lanes" })
    expect(byName.get("audit")?.status).toBe("skipped")
    expect(byName.get("pull")?.status).toBe("skipped")
    expect(byName.get("ask")?.status).toBe("due")
    expect(byName.get("ask")?.detail).toContain("askDue")
    expect(byName.get("record")?.status).toBe("skipped")
    expect(result.askDue).toBe(true)
    expect(result.askDueItems).toHaveLength(1)
    expect(result.counts.synced).toBe(3)
    expect(result.counts.askDueItems).toBe(1)

    // when: the persisted run record reads back with the same shape
    const record = JSON.parse(readFileSync(result.runPath as string, "utf8")) as Record<string, unknown>
    // then
    expect(record["startedAt"]).toBe(T0)
    expect(Array.isArray(record["stages"])).toBe(true)
    expect((record["counts"] as Record<string, number>)["synced"]).toBe(3)
  })

  test("#given 170 seeded run files #when hourly ticks #then retention prunes to 168 and keeps the new record", async () => {
    // given
    const setup = await setupWatcher()
    const runsDir = join(setup.doriDir, "loop", "runs")
    mkdirSync(runsDir, { recursive: true })
    for (let i = 0; i < 170; i += 1) {
      writeFileSync(join(runsDir, `run-${String(i).padStart(4, "0")}.json`), "{}\n", "utf8")
    }
    // when
    const result = await hourlyTick({ dataDir: setup.dataDir, now: T0 })
    // then
    expect(result.pruned).toBe(3)
    const remaining = readdirSync(runsDir).filter((name) => name.endsWith(".json"))
    expect(remaining).toHaveLength(168)
    expect(remaining).not.toContain("run-0000.json")
    expect(remaining).not.toContain("run-0001.json")
    expect(remaining).not.toContain("run-0002.json")
    expect(remaining).toContain("run-0003.json")
    expect(existsSync(result.runPath as string)).toBe(true)
  })

  test("#given an explicit gh runner and no pull port #when hourly ticks #then the pull stage imports through gh", async () => {
    // given
    const ghRunner: GhRunner = () => ({
      status: 0,
      stdout: JSON.stringify([{ number: 44, title: "Hourly pulled", body: "Placement: web" }]),
    })
    const setup = await setupWatcher({ ghRunner })
    // when
    const result = await setup.ticks.hourlyTick({ now: T0 })
    // then
    const pull = result.stages.find((stage) => stage.name === "pull")
    expect(pull?.status).toBe("ok")
    expect(pull?.counts.added).toBe(1)
    expect(listBacklog(setup.doriDir).items).toHaveLength(1)
  })
})

describe("duty and loop status tools", () => {
  test("#given duty_stop and duty_resume #when duty_status runs around them #then presence, reason, lanes, and last tick round-trip", async () => {
    // given
    const setup = await setupWatcher()
    seedLane(setup.doriDir, { key: "status-lane", status: "working", at: T0 })
    seedLane(setup.doriDir, { key: "status-wait", status: "waiting", at: T0 })

    // when
    const before = (await setup.tools["duty_status"]!.execute({}, makeToolCtx())) as Record<string, unknown>
    // then
    expect(before["stopFilePresent"]).toBe(false)
    expect(before["lanesByStatus"]).toEqual({ waiting: 1, working: 1 })
    expect(before["lastTick"]).toBeNull()

    // when
    const stopped = (await setup.tools["duty_stop"]!.execute({ reason: "harness maintenance" }, makeToolCtx())) as Record<string, unknown>
    const during = (await setup.tools["duty_status"]!.execute({}, makeToolCtx())) as Record<string, unknown>
    // then
    expect(stopped.ok).toBe(true)
    expect(during["stopFilePresent"]).toBe(true)
    expect(during["stopFile"]).toEqual({ reason: "harness maintenance", at: T0 })
    const stopOnDisk = JSON.parse(readFileSync(join(setup.doriDir, "duty", "stop.json"), "utf8")) as Record<string, unknown>
    expect(stopOnDisk["reason"]).toBe("harness maintenance")

    // when
    const resumed = (await setup.tools["duty_resume"]!.execute({}, makeToolCtx())) as Record<string, unknown>
    const after = (await setup.tools["duty_status"]!.execute({}, makeToolCtx())) as Record<string, unknown>
    // then
    expect(resumed).toMatchObject({ ok: true, stopFilePresent: false, removed: true })
    expect(after["stopFilePresent"]).toBe(false)
    expect(existsSync(join(setup.doriDir, "duty", "stop.json"))).toBe(false)

    // when: a real tick ran, duty_status surfaces lastTick from the state file
    setup.setNow(T0 + MIN)
    await setup.ticks.dutyTick()
    const ticked = (await setup.tools["duty_status"]!.execute({}, makeToolCtx())) as Record<string, unknown>
    // then
    expect(ticked["lastTick"]).toMatchObject({ at: T0 + MIN })
  })

  test("#given a held loop lock and a finished hourly run #when loop_status runs #then holder, last run summary, and run count report", async () => {
    // given
    const setup = await setupWatcher()
    const before = (await setup.tools["loop_status"]!.execute({}, makeToolCtx())) as Record<string, unknown>
    expect(before["lock"]).toMatchObject({ present: false, holder: null })
    expect(before["lastRun"]).toBeNull()
    expect(before["runCount"]).toBe(0)

    // when
    await setup.ticks.hourlyTick({ now: T0 })
    const holder = acquireLoopLock(join(setup.doriDir, "loop", "lock.json"), { staleMs: 60 * MIN, now: () => T0 + MIN })
    try {
      const status = (await setup.tools["loop_status"]!.execute({}, makeToolCtx())) as Record<string, unknown>
      // then
      const lock = status["lock"] as { present: boolean; holder: { pid: number; token: string } }
      expect(lock.present).toBe(true)
      expect(lock.holder.pid).toBe(holder.holder.pid)
      expect(lock.holder.token).toBe(holder.holder.token)
      expect(status["runCount"]).toBe(1)
      const lastRun = status["lastRun"] as { startedAt: number; stages: Array<{ name: string }> }
      expect(lastRun.startedAt).toBe(T0)
      expect(lastRun.stages.map((stage) => stage.name)).toEqual(["sync", "audit", "pull", "ask", "record"])
    } finally {
      holder.release()
    }
  })
})
