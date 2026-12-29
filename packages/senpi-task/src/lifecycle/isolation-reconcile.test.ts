import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { hostname } from "node:os"
import { join } from "node:path"

import { SAVED_FILE, type OwnerProbe, type OwnerStatus } from "@oh-my-opencode/isolation-core"

import { createIsolationRuntime } from "../isolation"
import { writeBaseline } from "../isolation/baseline-store"
import type { IsolationMergeResult, TaskRecord } from "../state"
import type { TaskRecordStore } from "../store"
import { createTaskLifecycle } from "./create"
import type { ProcessSignaller } from "./port"
import { FakeRegistry, cleanupProjects, seedRecord, settings, tempStore } from "./__fixtures__/lifecycle-fakes"
import { addSubmodule, cleanupIsolationProjects, tempGitRepo } from "../manager/__fixtures__/isolation-fakes"
import { NO_HOST_ENDPOINT, createHostSessionProbe, type HostSessionProbe } from "./host-session"

afterEach(() => {
  cleanupProjects()
  cleanupIsolationProjects()
})

const hostPid = 4242
const now = () => 9_000_000

type ProbeAnswers = {
  readonly pids?: ReadonlyMap<number, OwnerStatus>
  readonly sessions?: ReadonlyMap<string, OwnerStatus>
}

function fakeProbe(answers: ProbeAnswers): OwnerProbe {
  return {
    pidAlive: (pid) => answers.pids?.get(pid) ?? "dead",
    hostSessionAlive: async (socket) => answers.sessions?.get(socket) ?? "dead",
  }
}

function makeLifecycle(
  store: TaskRecordStore,
  options: {
    readonly homeDir: string
    readonly probe?: OwnerProbe
    readonly hostSessionProbe?: HostSessionProbe
    readonly alive?: Set<number>
    readonly ttlMs?: number
  },
) {
  const alive = options.alive ?? new Set<number>()
  const signaller: ProcessSignaller = {
    isAlive: (pid) => alive.has(pid),
    signal: (pid) => {
      alive.delete(pid)
    },
  }
  return createTaskLifecycle({
    hostEndpoint: NO_HOST_ENDPOINT,
    store,
    registry: new FakeRegistry(),
    config: settings(options.ttlMs === undefined ? {} : { ttl_ms: options.ttlMs }),
    hostPid,
    now,
    signaller,
    orphanKillDelayMs: 0,
    isolation: createIsolationRuntime({ homeDir: options.homeDir }),
    ...(options.probe === undefined ? {} : { isolationProbe: options.probe }),
    ...(options.hostSessionProbe === undefined ? {} : { hostSessionProbe: options.hostSessionProbe }),
    respawn: async () => ({ ok: false, disposition: "unrecoverable", code: "spawn_spec_unavailable", reason: "never" }),
    reattach: async () => ({ ok: true }),
  })
}

function seedClone(root: string, name: string, marker: Record<string, unknown> | null): string {
  const path = join(root, name)
  mkdirSync(join(path, "m"), { recursive: true })
  writeFileSync(join(path, ".omo-isolation-backend.json"), JSON.stringify({ backend: "rcopy" }))
  if (marker !== null) writeFileSync(join(path, ".omo-isolation-owner.json"), JSON.stringify(marker))
  return path
}

/** A clone whose own mark says that its work is saved. */
function seedSavedClone(root: string, name: string, marker: Record<string, unknown>): string {
  const path = seedClone(root, name, marker)
  writeFileSync(join(path, SAVED_FILE), "{}")
  return path
}

function marker(id: string, host: number, child?: Record<string, unknown>, host_name = hostname()) {
  return {
    id,
    hostname: host_name,
    created_at: 1,
    host: { pid: host, start_identity: null },
    ...(child === undefined ? {} : { child }),
  }
}

describe("startup isolation reclamation", () => {
  test("#given stale clones of many owner kinds #when a session starts #then only the provably dead ones whose work is saved are reclaimed", async () => {
    const fixture = tempGitRepo()
    const store = tempStore()
    const wt = join(fixture.homeDir, ".omo", "wt")
    mkdirSync(wt, { recursive: true })

    const deadHost = seedSavedClone(wt, "t0000000001", marker("t0000000001", 5001))
    const deadUnsaved = seedClone(wt, "t0000000010", marker("t0000000010", 5001))
    const deadCreating = seedClone(wt, "t0000000011.creating-5001", marker("t0000000011", 5001))
    // An unpublished clone has ten minutes of grace.
    utimesSync(deadCreating, new Date(0), new Date(0))
    const liveHost = seedSavedClone(wt, "t0000000002", marker("t0000000002", 5002))
    const liveChildPid = seedClone(
      wt,
      "t0000000003",
      marker("t0000000003", 5001, { kind: "process", pid: 5003, start_identity: null }),
    )
    const liveSession = seedClone(
      wt,
      "t0000000004",
      marker("t0000000004", 5001, { kind: "host-session", socket: "sock-alive", session_path: "/s/a" }),
    )
    const unknownSession = seedClone(
      wt,
      "t0000000005",
      marker("t0000000005", 5001, { kind: "host-session", socket: "sock-unknown", session_path: "/s/u" }),
    )
    const deadSession = seedSavedClone(
      wt,
      "t0000000006",
      marker("t0000000006", 5001, { kind: "host-session", socket: "sock-dead", session_path: "/s/d" }),
    )
    const retained = seedClone(wt, "t0000000007.retained-1700000000-abc", marker("t0000000007", 5001))
    const foreign = seedClone(wt, "t0000000008", marker("t0000000008", 5001, undefined, "some-other-box"))
    const creatingAlive = seedClone(wt, "t0000000009.creating-5002", marker("t0000000009", 5002))

    const lifecycle = makeLifecycle(store, {
      homeDir: fixture.homeDir,
      probe: fakeProbe({
        pids: new Map<number, OwnerStatus>([
          [5001, "dead"],
          [5002, "alive"],
          [5003, "alive"],
        ]),
        sessions: new Map<string, OwnerStatus>([
          ["sock-alive", "alive"],
          ["sock-unknown", "unknown"],
          ["sock-dead", "dead"],
        ]),
      }),
    })

    await lifecycle.reconcileOnSessionStart("session-resumed")

    expect(existsSync(deadHost)).toBe(false)
    expect(existsSync(deadSession)).toBe(false)
    expect(existsSync(deadCreating)).toBe(false)
    const others = [liveHost, liveChildPid, liveSession, unknownSession, retained, foreign, creatingAlive]
    for (const kept of [deadUnsaved, ...others]) expect(existsSync(kept)).toBe(true)
  })

  test("#given daemon-hosted clones and no injected owner probe #when a session starts #then the lifecycle's own host-session probe reclaims only ended sessions", async () => {
    const fixture = tempGitRepo()
    const store = tempStore()
    const wt = join(fixture.homeDir, ".omo", "wt")
    mkdirSync(wt, { recursive: true })
    const deadPid = 2_147_483_646
    const session = (socket: string, session_path: string) => ({ kind: "host-session", socket, session_path })

    const ended = seedSavedClone(wt, "t0000000011", marker("t0000000011", deadPid, session("sock-up", "/s/ended")))
    const daemonGone = seedSavedClone(
      wt,
      "t0000000012",
      marker("t0000000012", deadPid, session("sock-down", "/s/gone")),
    )
    const live = seedClone(wt, "t0000000013", marker("t0000000013", deadPid, session("sock-up", "/s/live")))
    const unlisted = seedClone(wt, "t0000000014", marker("t0000000014", deadPid, session("sock-nolist", "/s/u")))
    const awaitingRevival = seedClone(
      wt,
      "t0000000015",
      marker("t0000000015", deadPid, session("sock-up", "/s/parked")),
    )
    for (const [task_id, socket, session_path] of [
      ["st_00000011", "sock-up", "/s/ended"],
      ["st_00000012", "sock-down", "/s/gone"],
    ] as const) {
      seedRecord(store, {
        task_id,
        status: "completed",
        residency_state: "rpc_detached",
        runner_kind: "host-session",
        host_session: { socket, session_path, routing_id: `r-${task_id}`, instance_id: `i-${task_id}` },
      })
    }
    const parked = seedRecord(store, {
      task_id: "st_0000000f",
      parent_session_id: "session-not-resumed",
      status: "running",
      residency_state: "rpc_detached",
      runner_kind: "host-session",
      host_session: { socket: "sock-up", session_path: "/s/parked", routing_id: "r-15", instance_id: "i-15" },
    })
    store.replace({
      ...parked,
      isolation: {
        backend: "rcopy",
        merged_dir: join(awaitingRevival, "m"),
        base_dir: awaitingRevival,
        mode: "patch",
        apply: true,
      },
    })

    const lifecycle = makeLifecycle(store, {
      homeDir: fixture.homeDir,
      hostSessionProbe: createHostSessionProbe({
        daemonReachable: async (socket) => socket !== "sock-down",
        liveSessionPaths: async (socket) => {
          if (socket === "sock-up") return ["/s/live"]
          throw new Error(`no listing from ${socket}`)
        },
      }),
    })

    await lifecycle.reconcileOnSessionStart("session-resumed")

    expect(existsSync(ended)).toBe(false)
    expect(existsSync(daemonGone)).toBe(false)
    for (const kept of [live, unlisted, awaitingRevival]) expect(existsSync(kept)).toBe(true)
  })

  test("#given another project's parked daemon child whose host and daemon are both gone #when this project starts #then its clone and unmerged work survive", async () => {
    const fixture = tempGitRepo()
    const projectA = tempStore()
    const projectB = tempStore()
    const wt = join(fixture.homeDir, ".omo", "wt")
    mkdirSync(wt, { recursive: true })
    const deadPid = 2_147_483_646
    const parkedClone = seedClone(
      wt,
      "t0000000021",
      marker("t0000000021", deadPid, { kind: "host-session", socket: "sock-down", session_path: "/b/parked" }),
    )
    writeFileSync(join(parkedClone, "m", "owed.txt"), "unmerged work\n")
    const parked = seedRecord(projectB, {
      task_id: "st_00000021",
      parent_session_id: "project-b-parent",
      status: "running",
      residency_state: "rpc_detached",
      runner_kind: "host-session",
      host_session: { socket: "sock-down", session_path: "/b/parked", routing_id: "r-21", instance_id: "i-21" },
    })
    projectB.replace({
      ...parked,
      isolation: {
        backend: "rcopy",
        merged_dir: join(parkedClone, "m"),
        base_dir: parkedClone,
        mode: "patch",
        apply: true,
      },
    })

    const lifecycle = makeLifecycle(projectA, {
      homeDir: fixture.homeDir,
      hostSessionProbe: createHostSessionProbe({
        daemonReachable: async () => false,
        liveSessionPaths: async (socket) => {
          throw new Error(`no listing from ${socket}`)
        },
      }),
    })

    await lifecycle.reconcileOnSessionStart("project-a-parent")

    expect(projectB.load("st_00000021")?.status).toBe("running")
    expect(readFileSync(join(parkedClone, "m", "owed.txt"), "utf8")).toBe("unmerged work\n")
  })

  test("#given a host that crashed mid-run #when the next session starts #then the isolated delta is salvaged as artifacts and never auto-merged", async () => {
    const fixture = tempGitRepo()
    const store = tempStore()
    const runtime = createIsolationRuntime({ homeDir: fixture.homeDir })
    const baseline = await runtime.captureBaseline(fixture.repoRoot)
    const handle = await runtime.ensure({ repoRoot: fixture.repoRoot, id: "st_30000001", preferred: "auto" })
    writeFileSync(join(handle.mergedDir, "crashed.txt"), "work in flight\n")

    const baselineDir = join(store.stateDir, "isolation", "st_30000001")
    mkdirSync(baselineDir, { recursive: true })
    writeFileSync(join(baselineDir, "baseline.json"), JSON.stringify(baseline))

    const seeded = seedRecord(store, {
      task_id: "st_30000001",
      status: "running",
      residency_state: "resident",
      host_pid: 9999,
    })
    const record: TaskRecord = {
      ...seeded,
      isolation: {
        backend: handle.backend,
        merged_dir: handle.mergedDir,
        base_dir: handle.baseDir,
        mode: "patch",
        apply: true,
      },
    }
    store.replace(record)

    const lifecycle = makeLifecycle(store, {
      homeDir: fixture.homeDir,
      probe: fakeProbe({ pids: new Map<number, OwnerStatus>([[9999, "dead"]]) }),
    })

    await lifecycle.reconcileOnSessionStart("session-resumed")

    const settled = store.load("st_30000001")
    expect(settled?.status).toBe("lost")
    expect(settled?.isolation?.merge_result?.kind).toBe("retained")
    expect(settled?.isolation?.merge_result?.reason).toBe("host_crashed")
    const patchPath = settled?.isolation?.merge_result?.patchPath ?? ""
    expect(existsSync(patchPath)).toBe(true)
    expect(readFileSync(patchPath, "utf8")).toContain("crashed.txt")
    expect(existsSync(join(fixture.repoRoot, "crashed.txt"))).toBe(false)
  })

  for (const [damage, damageClone] of [
    ["edited a submodule", (clone: string) => writeFileSync(join(clone, "libs/sub/crashed.txt"), "work in flight\n")],
    ["left a clone no delta can be read from", (clone: string) => rmSync(join(clone, ".git/HEAD"), { force: true })],
  ] as const)
    test(`#given a crashed host whose child ${damage} #when the next session starts #then the sweep leaves the clone in place`, async () => {
      const fixture = tempGitRepo()
      addSubmodule(fixture, "libs/sub")
      const store = tempStore()
      const runtime = createIsolationRuntime({ homeDir: fixture.homeDir })
      const captured = await runtime.captureBaseline(fixture.repoRoot)
      const handle = await runtime.ensure({
        repoRoot: fixture.repoRoot,
        id: "st_30000002",
        preferred: "auto",
        owner: { host: { pid: 9999 } },
      })
      writeBaseline(store.stateDir, "st_30000002", await runtime.recordSubmodules(captured, handle.mergedDir))
      writeFileSync(join(handle.mergedDir, "crashed.txt"), "work in flight\n")
      damageClone(handle.mergedDir)
      const seeded = seedRecord(store, {
        task_id: "st_30000002",
        status: "running",
        residency_state: "resident",
        host_pid: 9999,
      })
      store.replace({
        ...seeded,
        isolation: {
          backend: handle.backend,
          merged_dir: handle.mergedDir,
          base_dir: handle.baseDir,
          mode: "patch",
          apply: true,
        },
      })
      const lifecycle = makeLifecycle(store, {
        homeDir: fixture.homeDir,
        probe: fakeProbe({ pids: new Map<number, OwnerStatus>([[9999, "dead"]]) }),
      })

      await lifecycle.reconcileOnSessionStart("session-resumed")

      const merge = store.load("st_30000002")?.isolation?.merge_result
      expect(merge?.kind).toBe("retained")
      expect(readFileSync(join(merge?.retainedDir ?? "", "crashed.txt"), "utf8")).toBe("work in flight\n")
    })

  test("#given another session's suspended child whose owner processes are gone #when this session starts #then its clone and unmerged work survive for that child's revival", async () => {
    const fixture = tempGitRepo()
    const store = tempStore()
    const runtime = createIsolationRuntime({ homeDir: fixture.homeDir })
    const handle = await runtime.ensure({ repoRoot: fixture.repoRoot, id: "st_30000002", preferred: "auto" })
    writeFileSync(join(handle.mergedDir, "suspended.txt"), "work owed to a revival\n")

    const seeded = seedRecord(store, {
      task_id: "st_30000002",
      parent_session_id: "another-parent",
      status: "running",
      residency_state: "persisted_only",
    })
    store.replace({
      ...seeded,
      isolation: {
        backend: handle.backend,
        merged_dir: handle.mergedDir,
        base_dir: handle.baseDir,
        mode: "patch",
        apply: true,
      },
    })

    const lifecycle = makeLifecycle(store, { homeDir: fixture.homeDir, probe: fakeProbe({}) })

    await lifecycle.reconcileOnSessionStart("session-resumed")

    expect(store.load("st_30000002")?.status).toBe("running")
    expect(readFileSync(join(handle.mergedDir, "suspended.txt"), "utf8")).toBe("work owed to a revival\n")
  })

  const failedCapture: IsolationMergeResult = { kind: "retained", changesApplied: false, error: "capture failed" }
  const captured: IsolationMergeResult = {
    kind: "retained",
    changesApplied: false,
    summaryPath: "/artifacts/summary.json",
    patchPath: "/artifacts/root.patch",
  }

  function seedSettledClone(
    store: TaskRecordStore,
    homeDir: string,
    name: string,
    task_id: string,
    merge_result: IsolationMergeResult,
    markerId = task_id,
  ): string {
    const clone = seedClone(join(homeDir, ".omo", "wt"), name, marker(markerId, 2_147_483_646))
    writeFileSync(join(clone, "m", "work.txt"), "child work\n")
    const seeded = seedRecord(store, { task_id, status: "completed", updated_at: new Date(0).toISOString() })
    store.replace({
      ...seeded,
      isolation: {
        backend: "rcopy",
        merged_dir: join(clone, "m"),
        base_dir: clone,
        mode: "patch",
        apply: true,
        merge_result,
      },
    })
    return clone
  }

  test("#given a finished task whose delta was never captured #when a session starts #then its clone, the only copy, survives", async () => {
    const fixture = tempGitRepo()
    const store = tempStore()
    const only = seedSettledClone(store, fixture.homeDir, "t0000000031", "st_00000031", failedCapture)
    const saved = seedSettledClone(store, fixture.homeDir, "t0000000032", "st_00000032", captured)

    await makeLifecycle(store, { homeDir: fixture.homeDir, probe: fakeProbe({}) }).reconcileOnSessionStart("parent")

    expect(readFileSync(join(only, "m", "work.txt"), "utf8")).toBe("child work\n")
    expect(existsSync(saved)).toBe(false)
  })

  test("#given another project's finished task whose delta was never captured #when this project starts first #then its clone, the only copy, survives", async () => {
    const fixture = tempGitRepo()
    const other = tempStore()
    const only = seedSettledClone(other, fixture.homeDir, "t0000000033", "st_00000033", failedCapture)
    const lifecycle = makeLifecycle(tempStore(), { homeDir: fixture.homeDir, probe: fakeProbe({}) })

    await lifecycle.reconcileOnSessionStart("parent")

    expect(readFileSync(join(only, "m", "work.txt"), "utf8")).toBe("child work\n")
  })

  test("#given another omo died while it expired the record of uncaptured work #when TTL cleans #then the record and the clone, the only copy, stay", async () => {
    const fixture = tempGitRepo()
    const store = tempStore()
    const only = seedSettledClone(store, fixture.homeDir, "t0000000034", "st_00000034", failedCapture)
    const begun = store.tombstoneIfExpired("st_00000034", () => false, { pid: 2_147_483_646, token: "died" })
    expect(begun.kind).toBe("tombstoned")
    const lifecycle = makeLifecycle(store, { homeDir: fixture.homeDir, probe: fakeProbe({}), ttlMs: 1 })

    expect((await lifecycle.cleanupExpiredRecords()).retained).toContain("st_00000034")

    expect(readFileSync(join(only, "m", "work.txt"), "utf8")).toBe("child work\n")
    expect(store.load("st_00000034")?.status).toBe("completed")
  })

  for (const [state, status] of [
    ["still runs", "alive"],
    ["may still run", "unknown"],
  ] as const)
    test(`#given a stopped task whose child ${state} #when a session starts #then its work is captured only once the child has ended`, async () => {
      const fixture = tempGitRepo()
      const store = tempStore()
      const id = "st_30000005"
      const runtime = createIsolationRuntime({ homeDir: fixture.homeDir })
      const handle = await runtime.ensure({ repoRoot: fixture.repoRoot, id, preferred: "auto" })
      writeBaseline(store.stateDir, id, await runtime.captureBaseline(fixture.repoRoot))
      await runtime.writeOwner(handle.baseDir, id, { host: { pid: 9999 }, child: { kind: "process", pid: 777 } })
      store.replace({
        ...seedRecord(store, { task_id: id, status: "cancelled" }),
        isolation: {
          backend: handle.backend,
          merged_dir: handle.mergedDir,
          base_dir: handle.baseDir,
          mode: "patch",
          apply: true,
        },
      })
      const start = (pids: ReadonlyMap<number, OwnerStatus>) =>
        makeLifecycle(store, { homeDir: fixture.homeDir, probe: fakeProbe({ pids }) }).reconcileOnSessionStart("later")

      await start(new Map([[777, status]]))
      writeFileSync(join(handle.mergedDir, "late.txt"), "written after the stop\n")
      await start(new Map())

      const patch = store.load(id)?.isolation?.merge_result?.patchPath
      expect(readFileSync(patch ?? "", "utf8")).toContain("+written after the stop")
      expect(existsSync(handle.baseDir)).toBe(false)
    })

  for (const [owner, stamp, pids, captured] of [
    [
      "the omo that started it still runs",
      { host: { pid: 9999 }, child: { kind: "process", pid: 777 } },
      [[9999, "alive"]],
      true,
    ],
    ["it ran inside this omo", { host: { pid: hostPid } }, [[hostPid, "alive"]], true],
    ["it runs inside another omo", { host: { pid: 9999 } }, [[9999, "alive"]], false],
  ] as const)
    test(`#given a stopped task whose child has no live process of its own and ${owner} #when a session starts #then its work is captured now: ${captured}`, async () => {
      const fixture = tempGitRepo()
      const store = tempStore()
      const id = "st_30000006"
      const runtime = createIsolationRuntime({ homeDir: fixture.homeDir })
      const handle = await runtime.ensure({ repoRoot: fixture.repoRoot, id, preferred: "auto" })
      writeBaseline(store.stateDir, id, await runtime.captureBaseline(fixture.repoRoot))
      await runtime.writeOwner(handle.baseDir, id, stamp)
      writeFileSync(join(handle.mergedDir, "work.txt"), "child work\n")
      store.replace({
        ...seedRecord(store, { task_id: id, status: "lost" }),
        isolation: {
          backend: handle.backend,
          merged_dir: handle.mergedDir,
          base_dir: handle.baseDir,
          mode: "patch",
          apply: true,
        },
      })

      const probe = fakeProbe({ pids: new Map<number, OwnerStatus>(pids) })
      await makeLifecycle(store, { homeDir: fixture.homeDir, probe }).reconcileOnSessionStart("later")

      expect(store.load(id)?.isolation?.merge_result !== undefined).toBe(captured)
    })

  test("#given expired records that still have clones #when TTL cleans #then a captured clone goes with its record and an uncaptured one keeps it", async () => {
    const fixture = tempGitRepo()
    const store = tempStore()
    const saved = seedSettledClone(store, fixture.homeDir, "t0000000041", "st_00000041", captured)
    const only = seedSettledClone(store, fixture.homeDir, "t0000000042", "st_00000042", failedCapture)
    const reused = seedSettledClone(store, fixture.homeDir, "t0000000043", "st_00000043", captured, "st_other")
    const lifecycle = makeLifecycle(store, { homeDir: fixture.homeDir, probe: fakeProbe({}), ttlMs: 1 })

    const result = await lifecycle.cleanupExpiredRecords()

    expect(result.deleted.toSorted()).toEqual(["st_00000041", "st_00000043"])
    expect(existsSync(saved)).toBe(false)
    expect(existsSync(join(only, "m", "work.txt"))).toBe(true)
    expect(store.load("st_00000042")?.status).toBe("completed")
    expect(existsSync(reused)).toBe(true)
  })

  test("#given an expired record whose clone cannot be removed #when TTL cleans #then the record stays so the next sweep retries", async () => {
    const fixture = tempGitRepo()
    const store = tempStore()
    const clone = seedSettledClone(store, fixture.homeDir, "t0000000051", "st_00000051", captured)
    writeFileSync(join(clone, ".omo-isolation-backend.json"), "{}")
    const lifecycle = makeLifecycle(store, { homeDir: fixture.homeDir, probe: fakeProbe({}), ttlMs: 1 })

    expect((await lifecycle.cleanupExpiredRecords()).retained).toContain("st_00000051")
    expect(store.load("st_00000051")?.status).toBe("completed")

    writeFileSync(join(clone, ".omo-isolation-backend.json"), JSON.stringify({ backend: "rcopy" }))
    expect((await lifecycle.cleanupExpiredRecords()).deleted).toContain("st_00000051")
    expect(existsSync(clone)).toBe(false)
  })
})
