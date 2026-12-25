// given / when / then
// K1 (DORI-COMPAT-PLAN section 5): fake-host lane lifecycle. lane_start
// writes registry+brief and refuses placement-less briefs; lane_report
// appends the journal and resets nudges; lane_ready without evidence
// refuses; lane_done on non-ready refuses; lane_done with unpushed work
// refuses.
//
// Soft service keys exercised at call time:
//   - "session-runtime": { probe({sessionID}) -> {ok} } (lane-runtime port)
//   - "task-ledger": { create({title,prompt,sessionID?}) -> {id} }
//   - "memory": { list(agentID) -> records } lessons are records tagged
//     "lesson"; scope "global" (field or tag) counts global, else repo.
//   - "dori-watchers.guard": fn({key,placement,...}) -> false refuses.
//   - "dori-gate.done-verifier": fn({key,doneContract,lane}) -> false refuses.

import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { ToolContext, V1ToolDefinition } from "../src/kernel/host-types.ts"
import type { FeatureContext, PromptGatePort } from "../src/kernel/micro-feature.ts"
import {
  createDoriLanesFeature,
  DORI_LANE_AGENTS,
  DORI_LANE_TOOLS,
  DONE_VERIFIER_SERVICE_KEY,
  GUARD_SERVICE_KEY,
  MAX_GLOBAL_LESSONS,
  MAX_REPO_LESSONS,
  MEMORY_SERVICE_KEY,
  RESERVED_LANE_KEYS,
  SESSION_RUNTIME_SERVICE_KEY,
  TASK_LEDGER_SERVICE_KEY,
  type DoriLanesDeps,
  type GitRunner,
} from "../src/features/dori-lanes.ts"
import {
  briefFilePath,
  enqueueInbox,
  getLane,
  laneFilePath,
  readBrief,
  readReports,
  updateLane,
} from "../src/features/dori-lane-store.ts"

const toolCtx: ToolContext = { sessionID: "ses-lead", ask: async () => undefined, abort: () => {} }
const NOW = 1_700_000_000_000

const tempRoots: string[] = []
afterEach(() => {
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function briefWithPlacement(placement: string, extra = "Fix the login redirect loop."): string {
  return `# Lane brief\nPlacement: ${placement}\n\n${extra}`
}

interface Harness {
  tools: Record<string, V1ToolDefinition>
  ctx: FeatureContext
  storeDir: string
  dataDir: string
  services: Map<string, unknown>
  injectCalls: Array<{ sessionID: string; text: string; marker?: string; source: string }>
  gitCalls: string[][]
  feature: ReturnType<typeof createDoriLanesFeature>
}

interface HarnessOptions {
  services?: Map<string, unknown>
  gitRunner?: GitRunner
  deps?: DoriLanesDeps
  injectStatus?: "dispatched" | "skipped-active" | "skipped-duplicate" | "failed"
  injectThrows?: boolean
}

async function makeHarness(opts: HarnessOptions = {}): Promise<Harness> {
  const dataDir = mkdtempSync(join(tmpdir(), "dori-lanes-"))
  tempRoots.push(dataDir)
  const services = opts.services ?? new Map<string, unknown>()
  const injectCalls: Harness["injectCalls"] = []
  const gitCalls: string[][] = []
  const injector: PromptGatePort = {
    inject: async (input) => {
      injectCalls.push(input)
      if (opts.injectThrows === true) throw new Error("gate dispatch exploded")
      return { status: opts.injectStatus ?? "dispatched" }
    },
    isActive: async () => false,
  }
  const gitRunner: GitRunner = opts.gitRunner ?? ((argv) => {
    gitCalls.push([...argv])
    if (argv[0] === "status") return { status: 0, stdout: "" }
    if (argv[0] === "rev-list") return { status: 0, stdout: "0\n" }
    return { status: 0, stdout: "" }
  })
  const feature = createDoriLanesFeature({ gitRunner, now: () => NOW, cwd: dataDir, ...(opts.deps ?? {}) })
  const ctx: FeatureContext = {
    log: () => {},
    location: { directory: dataDir, worktree: dataDir },
    options: {},
    config: {},
    client: { session: { prompt: async () => null, promptAsync: async () => null, messages: async () => [], abort: async () => null } },
    storage: { get: async () => undefined, set: async () => {}, delete: async () => {} },
    paths: { agentDir: dataDir, dataDir, projectDir: dataDir },
    injector,
    services,
    deferStartupWork: () => {},
  }
  const registration = await feature.init(ctx)
  const tools = (registration.tools ?? {}) as Record<string, V1ToolDefinition>
  return { tools, ctx, storeDir: join(dataDir, "dori"), dataDir, services, injectCalls, gitCalls, feature }
}

async function call(tools: Record<string, V1ToolDefinition>, name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const tool = tools[name]
  if (tool === undefined) throw new Error(`tool ${name} not registered`)
  const raw: unknown = await tool.execute(args, toolCtx)
  if (raw === null || typeof raw !== "object") throw new Error(`tool ${name} returned a non-object`)
  return raw as Record<string, unknown>
}

function runtimeProbeOk(): Map<string, unknown> {
  return new Map<string, unknown>([
    [SESSION_RUNTIME_SERVICE_KEY, { probe: async () => ({ ok: true, probe: "idle", state: "idle" }) }],
  ])
}

describe("dori-lanes registration", () => {
  test("#given the feature factory #when inspected #then name, provides, requires, and claims match the plan row", async () => {
    // given
    const harness = await makeHarness()

    // when
    const feature = harness.feature

    // then
    expect(feature.name).toBe("dori-lanes")
    expect(feature.provides).toEqual(["lane-registry", "brief-store"])
    expect(feature.requires).toEqual(["session-runtime", "task-ledger"])
    expect(feature.claims?.tools).toEqual([...DORI_LANE_TOOLS])
    expect(feature.claims?.agents).toEqual([...DORI_LANE_AGENTS])
    expect(feature.claims?.commands).toEqual(["/dori"])
    expect(Object.keys(harness.tools).sort()).toEqual([...DORI_LANE_TOOLS].sort())
  })

  test("#given init #when the registration is read #then dori-lead and dori-reviewer agents and the /dori command are present", async () => {
    // given
    const harness = await makeHarness()
    const registration = await harness.feature.init(harness.ctx)

    // when
    const agents = (registration.agents ?? {}) as Record<string, Record<string, unknown>>
    const commands = (registration.commands ?? {}) as Record<string, Record<string, unknown>>

    // then
    expect(Object.keys(agents).sort()).toEqual(["dori-lead", "dori-reviewer"])
    expect(typeof agents["dori-lead"]?.["description"]).toBe("string")
    expect(typeof agents["dori-reviewer"]?.["description"]).toBe("string")
    expect(typeof commands["/dori"]?.["template"]).toBe("string")
    expect(String(commands["/dori"]?.["template"])).toContain("lane_status")
  })
})

describe("lane_start placement gate", () => {
  test("#given a brief with no Placement line #when lane_start runs #then it refuses and writes no lane", async () => {
    // given
    const harness = await makeHarness({ services: runtimeProbeOk() })

    // when
    const result = await call(harness.tools, "lane_start", {
      key: "fix-login",
      placement: "web",
      brief: "# Lane brief\n\nNo placement line here.",
      sessionID: "ses-lane-1",
    })

    // then
    expect(result["ok"]).toBe(false)
    expect(result["code"]).toBe("placement_line_missing")
    expect(result["kind"]).toBe("usage")
    expect(existsSync(laneFilePath(harness.storeDir, "fix-login"))).toBe(false)
  })

  test("#given a brief Placement line that disagrees with the argument #when lane_start runs #then it refuses as a mismatch", async () => {
    // given
    const harness = await makeHarness({ services: runtimeProbeOk() })

    // when
    const result = await call(harness.tools, "lane_start", {
      key: "fix-login",
      placement: "web",
      brief: briefWithPlacement("app:vault"),
      sessionID: "ses-lane-1",
    })

    // then
    expect(result["ok"]).toBe(false)
    expect(result["code"]).toBe("placement_mismatch")
    expect(result["briefPlacement"]).toBe("app:vault")
    expect(result["placement"]).toBe("web")
    expect(existsSync(laneFilePath(harness.storeDir, "fix-login"))).toBe(false)
  })

  test("#given a non-canonical placement in arg and brief #when lane_start runs #then it refuses naming the canonical set", async () => {
    // given
    const harness = await makeHarness({ services: runtimeProbeOk() })

    // when
    const result = await call(harness.tools, "lane_start", {
      key: "fix-login",
      placement: "moon",
      brief: briefWithPlacement("moon"),
      sessionID: "ses-lane-1",
    })

    // then
    expect(result["ok"]).toBe(false)
    expect(result["code"]).toBe("placement_not_canonical")
    expect(String(result["hint"])).toContain("web")
    expect(String(result["hint"])).toContain("app:vault")
    expect(existsSync(laneFilePath(harness.storeDir, "fix-login"))).toBe(false)
  })
})

describe("lane_start key rules", () => {
  test("#given a reserved key #when lane_start runs #then it refuses for every reserved key", async () => {
    // given
    const harness = await makeHarness({ services: runtimeProbeOk() })

    // when
    const results: Record<string, unknown>[] = []
    for (const key of RESERVED_LANE_KEYS) {
      results.push(await call(harness.tools, "lane_start", { key, placement: "web", brief: briefWithPlacement("web"), sessionID: "ses-1" }))
    }

    // then
    expect(results).toHaveLength(2)
    for (const result of results) {
      expect(result["ok"]).toBe(false)
      expect(result["code"]).toBe("reserved_lane_key")
    }
  })

  test("#given a malformed key #when lane_start runs #then the store usage refusal surfaces", async () => {
    // given
    const harness = await makeHarness({ services: runtimeProbeOk() })

    // when
    const result = await call(harness.tools, "lane_start", { key: "Fix_Login", placement: "web", brief: briefWithPlacement("web") })

    // then
    expect(result["ok"]).toBe(false)
    expect(result["kind"]).toBe("usage")
  })

  test("#given an existing lane key #when lane_start runs again #then it refuses with lane_exists", async () => {
    // given
    const harness = await makeHarness({ services: runtimeProbeOk() })
    const first = await call(harness.tools, "lane_start", { key: "fix-login", placement: "web", brief: briefWithPlacement("web"), sessionID: "ses-1" })
    expect(first["ok"]).toBe(true)

    // when
    const second = await call(harness.tools, "lane_start", { key: "fix-login", placement: "web", brief: briefWithPlacement("web"), sessionID: "ses-2" })

    // then
    expect(second["ok"]).toBe(false)
    expect(second["code"]).toBe("lane_exists")
    expect(second["kind"]).toBe("wrong_state")
  })
})

describe("lane_start happy paths and startup verdicts", () => {
  test("#given session, runtime probe ok, task-ledger and no guard #when lane_start runs #then lane+brief+footer exist, task registered, notice injected, absence labelled", async () => {
    // given
    const services = runtimeProbeOk()
    const created: unknown[] = []
    services.set(TASK_LEDGER_SERVICE_KEY, {
      create: (input: unknown) => {
        created.push(input)
        return { id: "task-42" }
      },
    })
    const harness = await makeHarness({ services })

    // when
    const result = await call(harness.tools, "lane_start", {
      key: "fix-login",
      placement: "web",
      brief: briefWithPlacement("web"),
      sessionID: "ses-lane-1",
      goal: "stop the redirect loop",
    })

    // then
    expect(result["ok"]).toBe(true)
    expect(result["startupVerdict"]).toBe("STARTUP_OK")
    expect(result["status"]).toBe("working")
    expect(result["taskID"]).toBe("task-42")
    expect(result["taskAbsent"]).toBe(false)
    expect(result["guardAbsent"]).toBe(true)
    expect(result["lessonsInjected"]).toBe(0)
    expect(result["lessonsAbsent"]).toBe(true)
    expect(created).toHaveLength(1)
    const lane = getLane(harness.storeDir, "fix-login")
    expect(lane?.status).toBe("working")
    expect(lane?.taskID).toBe("task-42")
    expect(lane?.startupVerdict).toBe("STARTUP_OK")
    expect(lane?.sessionID).toBe("ses-lane-1")
    const brief = readBrief(harness.storeDir, "fix-login") ?? ""
    expect(brief).toContain("Placement: web")
    expect(brief).toContain("lane_report")
    expect(brief).toContain("lane_checkpoint")
    expect(brief).toContain("lane_ready")
    expect(harness.injectCalls).toHaveLength(1)
    expect(harness.injectCalls[0]?.sessionID).toBe("ses-lane-1")
    expect(harness.injectCalls[0]?.marker).toBe("dori-lane-start:fix-login")
    expect(harness.injectCalls[0]?.source).toBe("dori-lanes")
    expect(result["delivery"]).toMatchObject({ attempted: true, status: "dispatched" })
  })

  test("#given no sessionID #when lane_start runs #then status is waiting and the verdict is STARTUP_NO_GOAL with no delivery", async () => {
    // given
    const harness = await makeHarness({ services: runtimeProbeOk() })

    // when
    const result = await call(harness.tools, "lane_start", { key: "docs-pass", placement: "none", brief: briefWithPlacement("none") })

    // then
    expect(result["ok"]).toBe(true)
    expect(result["status"]).toBe("waiting")
    expect(result["startupVerdict"]).toBe("STARTUP_NO_GOAL")
    expect(result["delivery"]).toMatchObject({ attempted: false })
    expect(harness.injectCalls).toHaveLength(0)
    expect(getLane(harness.storeDir, "docs-pass")?.status).toBe("waiting")
  })

  test("#given a session whose runtime probe fails #when lane_start runs #then the verdict is STARTUP_ERROR but the lane is created working", async () => {
    // given
    const services = new Map<string, unknown>([
      [SESSION_RUNTIME_SERVICE_KEY, { probe: async () => ({ ok: false, probe: "gone" }) }],
    ])
    const harness = await makeHarness({ services })

    // when
    const result = await call(harness.tools, "lane_start", {
      key: "fix-login",
      placement: "web",
      brief: briefWithPlacement("web"),
      sessionID: "ses-missing",
      goal: "ship it",
    })

    // then
    expect(result["ok"]).toBe(true)
    expect(result["startupVerdict"]).toBe("STARTUP_ERROR")
    expect(result["runtimeAbsent"]).toBe(false)
    expect(getLane(harness.storeDir, "fix-login")?.status).toBe("working")
  })

  test("#given a session but no runtime service and a goal #when lane_start runs #then verdict is STARTUP_ERROR labelled runtimeAbsent", async () => {
    // given
    const harness = await makeHarness()

    // when
    const result = await call(harness.tools, "lane_start", {
      key: "fix-login",
      placement: "web",
      brief: briefWithPlacement("web"),
      sessionID: "ses-1",
      goal: "ship it",
    })

    // then
    expect(result["ok"]).toBe(true)
    expect(result["startupVerdict"]).toBe("STARTUP_ERROR")
    expect(result["runtimeAbsent"]).toBe(true)
  })

  test("#given a session but no runtime service and no goal #when lane_start runs #then verdict is STARTUP_NO_GOAL", async () => {
    // given
    const harness = await makeHarness()

    // when
    const result = await call(harness.tools, "lane_start", {
      key: "fix-login",
      placement: "web",
      brief: briefWithPlacement("web"),
      sessionID: "ses-1",
    })

    // then
    expect(result["ok"]).toBe(true)
    expect(result["startupVerdict"]).toBe("STARTUP_NO_GOAL")
    expect(result["runtimeAbsent"]).toBe(true)
  })

  test("#given the injector throws #when lane_start runs #then the lane still exists and delivery failure is reported honestly", async () => {
    // given
    const harness = await makeHarness({ services: runtimeProbeOk(), injectThrows: true })

    // when
    const result = await call(harness.tools, "lane_start", {
      key: "fix-login",
      placement: "web",
      brief: briefWithPlacement("web"),
      sessionID: "ses-1",
    })

    // then
    expect(result["ok"]).toBe(true)
    expect(result["delivery"]).toMatchObject({ attempted: true, status: "failed" })
    expect(String((result["delivery"] as Record<string, unknown>)["error"])).toContain("gate dispatch exploded")
    expect(getLane(harness.storeDir, "fix-login")?.status).toBe("working")
  })
})

describe("lane_start host guard", () => {
  test("#given a guard service returning false #when lane_start runs #then it refuses naming the guard and creates nothing", async () => {
    // given
    const services = runtimeProbeOk()
    services.set(GUARD_SERVICE_KEY, async () => false)
    const harness = await makeHarness({ services })

    // when
    const result = await call(harness.tools, "lane_start", {
      key: "fix-login",
      placement: "web",
      brief: briefWithPlacement("web"),
      sessionID: "ses-1",
    })

    // then
    expect(result["ok"]).toBe(false)
    expect(result["code"]).toBe("guard_refused")
    expect(String(result["error"])).toContain(GUARD_SERVICE_KEY)
    expect(existsSync(laneFilePath(harness.storeDir, "fix-login"))).toBe(false)
    expect(existsSync(briefFilePath(harness.storeDir, "fix-login"))).toBe(false)
  })

  test("#given a guard service allowing launch #when lane_start runs #then it proceeds and guardAbsent is false", async () => {
    // given
    const services = runtimeProbeOk()
    const seen: unknown[] = []
    services.set(GUARD_SERVICE_KEY, {
      canLaunch: async (input: unknown) => {
        seen.push(input)
        return { allowed: true }
      },
    })
    const harness = await makeHarness({ services })

    // when
    const result = await call(harness.tools, "lane_start", { key: "fix-login", placement: "web", brief: briefWithPlacement("web"), sessionID: "ses-1" })

    // then
    expect(result["ok"]).toBe(true)
    expect(result["guardAbsent"]).toBe(false)
    expect(seen).toHaveLength(1)
  })
})

describe("lane_start lessons injection", () => {
  test("#given 6 global and 10 repo lessons #when lane_start runs #then brief carries exactly 4 global and 8 repo lessons", async () => {
    // given
    const services = runtimeProbeOk()
    services.set(MEMORY_SERVICE_KEY, {
      list: async () => [
        ...Array.from({ length: 6 }, (_, i) => ({ id: `g${i}`, text: `global lesson ${i}`, tags: ["lesson", "global"] })),
        ...Array.from({ length: 10 }, (_, i) => ({ id: `r${i}`, text: `repo lesson ${i}`, tags: ["lesson"] })),
        { id: "noise", text: "not a lesson", tags: ["fact"] },
      ],
    })
    const harness = await makeHarness({ services })

    // when
    const result = await call(harness.tools, "lane_start", { key: "fix-login", placement: "web", brief: briefWithPlacement("web"), sessionID: "ses-1" })

    // then
    expect(result["ok"]).toBe(true)
    expect(result["lessonsGlobal"]).toBe(MAX_GLOBAL_LESSONS)
    expect(result["lessonsRepo"]).toBe(MAX_REPO_LESSONS)
    expect(result["lessonsInjected"]).toBe(MAX_GLOBAL_LESSONS + MAX_REPO_LESSONS)
    expect(result["lessonsAbsent"]).toBe(false)
    const brief = readBrief(harness.storeDir, "fix-login") ?? ""
    expect(brief).toContain("## Lessons")
    expect(brief).toContain("global lesson 0")
    expect(brief).toContain("global lesson 3")
    expect(brief).not.toContain("global lesson 4")
    expect(brief).toContain("repo lesson 7")
    expect(brief).not.toContain("repo lesson 8")
    expect(brief).not.toContain("not a lesson")
  })

  test("#given a listLessons duck port via deps.lessonsPort #when lane_start runs #then caps still apply per scope", async () => {
    // given
    const lessonsPort = {
      listLessons: async (scope: string) =>
        Array.from({ length: 9 }, (_, i) => `${scope} lesson ${i}`),
    }
    const harness = await makeHarness({ services: runtimeProbeOk(), deps: { lessonsPort } })

    // when
    const result = await call(harness.tools, "lane_start", { key: "fix-login", placement: "web", brief: briefWithPlacement("web"), sessionID: "ses-1" })

    // then
    expect(result["ok"]).toBe(true)
    expect(result["lessonsGlobal"]).toBe(4)
    expect(result["lessonsRepo"]).toBe(8)
    expect(result["lessonsInjected"]).toBe(12)
  })
})

describe("lane_report", () => {
  test("#given a lane with nudges seeded #when lane_report runs #then nudges reset and the journal gains a report entry", async () => {
    // given
    const harness = await makeHarness({ services: runtimeProbeOk() })
    const started = await call(harness.tools, "lane_start", { key: "fix-login", placement: "web", brief: briefWithPlacement("web"), sessionID: "ses-1" })
    expect(started["ok"]).toBe(true)
    updateLane(harness.storeDir, "fix-login", { nudgeCount: 3, lastNudgeAt: NOW - 1000 })

    // when
    const result = await call(harness.tools, "lane_report", { key: "fix-login", text: "Halfway: redirect fixed, tests next.", evidence: ["test/login.test.ts"] })

    // then
    expect(result["ok"]).toBe(true)
    const lane = getLane(harness.storeDir, "fix-login")
    expect(lane?.nudgeCount).toBe(0)
    expect(lane?.lastNudgeAt).toBeUndefined()
    expect(lane?.lastReportAt).toBe(NOW)
    const reports = readReports(harness.storeDir, "fix-login")
    expect(reports).toHaveLength(1)
    expect(reports[0]?.["kind"]).toBe("report")
    expect(reports[0]?.["evidence"]).toEqual(["test/login.test.ts"])
  })

  test("#given a report with status waiting #when lane_report runs #then the lane status flips to waiting", async () => {
    // given
    const harness = await makeHarness({ services: runtimeProbeOk() })
    await call(harness.tools, "lane_start", { key: "fix-login", placement: "web", brief: briefWithPlacement("web"), sessionID: "ses-1" })

    // when
    const result = await call(harness.tools, "lane_report", { key: "fix-login", text: "Blocked on review.", status: "waiting" })

    // then
    expect(result["ok"]).toBe(true)
    expect(getLane(harness.storeDir, "fix-login")?.status).toBe("waiting")
  })

  test("#given an unknown lane #when lane_report runs #then it refuses not_found", async () => {
    // given
    const harness = await makeHarness()

    // when
    const result = await call(harness.tools, "lane_report", { key: "ghost-lane", text: "anyone there?" })

    // then
    expect(result["ok"]).toBe(false)
    expect(result["kind"]).toBe("not_found")
    expect(result["code"]).toBe("lane_not_found")
  })
})

describe("lane_ready and lane_done gates", () => {
  async function startWorkingLane(harness: Harness, key = "fix-login", extra: Record<string, unknown> = {}): Promise<void> {
    const result = await call(harness.tools, "lane_start", {
      key,
      placement: "web",
      brief: briefWithPlacement("web"),
      sessionID: "ses-1",
      ...extra,
    })
    expect(result["ok"]).toBe(true)
  }

  test("#given a working lane #when lane_ready runs without evidence #then it refuses", async () => {
    // given
    const harness = await makeHarness({ services: runtimeProbeOk() })
    await startWorkingLane(harness)

    // when
    const missing = await call(harness.tools, "lane_ready", { key: "fix-login" })
    const empty = await call(harness.tools, "lane_ready", { key: "fix-login", evidence: [] })
    const blank = await call(harness.tools, "lane_ready", { key: "fix-login", evidence: ["  "] })

    // then
    expect(missing["ok"]).toBe(false)
    expect(missing["code"]).toBe("evidence_required")
    expect(empty["ok"]).toBe(false)
    expect(empty["code"]).toBe("evidence_required")
    expect(blank["ok"]).toBe(false)
    expect(getLane(harness.storeDir, "fix-login")?.status).toBe("working")
  })

  test("#given a working lane #when lane_ready runs with evidence #then status becomes ready and a second ready refuses", async () => {
    // given
    const harness = await makeHarness({ services: runtimeProbeOk() })
    await startWorkingLane(harness)

    // when
    const ready = await call(harness.tools, "lane_ready", { key: "fix-login", evidence: ["bun test test/login.test.ts passed"] })
    const again = await call(harness.tools, "lane_ready", { key: "fix-login", evidence: ["more proof"] })

    // then
    expect(ready["ok"]).toBe(true)
    expect(getLane(harness.storeDir, "fix-login")?.status).toBe("ready")
    expect(again["ok"]).toBe(false)
    expect(again["code"]).toBe("invalid_lane_state")
    expect(again["kind"]).toBe("wrong_state")
  })

  test("#given a merely working lane #when lane_done runs #then it refuses from non-ready", async () => {
    // given
    const harness = await makeHarness({ services: runtimeProbeOk() })
    await startWorkingLane(harness)

    // when
    const result = await call(harness.tools, "lane_done", { key: "fix-login" })

    // then
    expect(result["ok"]).toBe(false)
    expect(result["code"]).toBe("invalid_lane_state")
    expect(result["status"]).toBe("working")
    expect(harness.gitCalls).toHaveLength(0)
  })

  test("#given a ready lane with a dirty worktree #when lane_done runs #then it refuses worktree_dirty", async () => {
    // given
    const gitRunner: GitRunner = (argv) => {
      if (argv[0] === "status") return { status: 0, stdout: " M src/login.ts\n" }
      return { status: 0, stdout: "0\n" }
    }
    const harness = await makeHarness({ services: runtimeProbeOk(), gitRunner })
    await startWorkingLane(harness)
    await call(harness.tools, "lane_ready", { key: "fix-login", evidence: ["done"] })

    // when
    const result = await call(harness.tools, "lane_done", { key: "fix-login" })

    // then
    expect(result["ok"]).toBe(false)
    expect(result["code"]).toBe("worktree_dirty")
    expect(getLane(harness.storeDir, "fix-login")?.status).toBe("ready")
  })

  test("#given a ready lane with unpushed commits #when lane_done runs #then it refuses unpushed_commits with the count", async () => {
    // given
    const gitRunner: GitRunner = (argv) => {
      if (argv[0] === "status") return { status: 0, stdout: "" }
      if (argv[0] === "rev-list") return { status: 0, stdout: "2\n" }
      return { status: 0, stdout: "" }
    }
    const harness = await makeHarness({ services: runtimeProbeOk(), gitRunner })
    await startWorkingLane(harness)
    await call(harness.tools, "lane_ready", { key: "fix-login", evidence: ["done"] })

    // when
    const result = await call(harness.tools, "lane_done", { key: "fix-login" })

    // then
    expect(result["ok"]).toBe(false)
    expect(result["code"]).toBe("unpushed_commits")
    expect(result["git"]).toMatchObject({ dirty: false, unpushed: 2 })
    expect(getLane(harness.storeDir, "fix-login")?.status).toBe("ready")
  })

  test("#given a ready lane with doneContract and no verifier service #when lane_done runs clean #then it claims done evidence-only (doneContractVerified false)", async () => {
    // given
    const harness = await makeHarness({ services: runtimeProbeOk() })
    await startWorkingLane(harness, "fix-login", { doneContract: "Done = command: bun test" })
    await call(harness.tools, "lane_ready", { key: "fix-login", evidence: ["done"] })

    // when
    const result = await call(harness.tools, "lane_done", { key: "fix-login" })

    // then
    expect(result["ok"]).toBe(true)
    expect(result["doneContractVerified"]).toBe(false)
    expect(result["doneVerifierAbsent"]).toBe(true)
    expect(result["git"]).toMatchObject({ dirty: false, unpushed: 0 })
    expect(getLane(harness.storeDir, "fix-login")?.status).toBe("done-claimed")
    expect(harness.gitCalls).toEqual([
      ["status", "--porcelain"],
      ["rev-list", "--count", "@{upstream}..HEAD"],
    ])
  })

  test("#given a ready lane whose done-contract verifier refuses #when lane_done runs #then it refuses before git checks", async () => {
    // given
    const services = runtimeProbeOk()
    services.set(DONE_VERIFIER_SERVICE_KEY, async () => ({ verified: false }))
    const harness = await makeHarness({ services })
    await startWorkingLane(harness, "fix-login", { doneContract: "Done = merged: PR-7" })
    await call(harness.tools, "lane_ready", { key: "fix-login", evidence: ["done"] })

    // when
    const result = await call(harness.tools, "lane_done", { key: "fix-login" })

    // then
    expect(result["ok"]).toBe(false)
    expect(result["code"]).toBe("done_contract_unverified")
    expect(result["doneContractVerified"]).toBe(false)
    expect(harness.gitCalls).toHaveLength(0)
    expect(getLane(harness.storeDir, "fix-login")?.status).toBe("ready")
  })

  test("#given a ready lane whose done-contract verifier passes #when lane_done runs clean #then doneContractVerified is true", async () => {
    // given
    const services = runtimeProbeOk()
    services.set(DONE_VERIFIER_SERVICE_KEY, async () => ({ verified: true }))
    const harness = await makeHarness({ services })
    await startWorkingLane(harness, "fix-login", { doneContract: "Done = file: REPORT.md" })
    await call(harness.tools, "lane_ready", { key: "fix-login", evidence: ["done"] })

    // when
    const result = await call(harness.tools, "lane_done", { key: "fix-login" })

    // then
    expect(result["ok"]).toBe(true)
    expect(result["doneContractVerified"]).toBe(true)
    expect(result["doneVerifierAbsent"]).toBe(false)
  })
})

describe("lane_checkpoint first-close-wins", () => {
  test("#given a recorded step #when the same stepId checkpoints again #then appended is false and the existing record wins", async () => {
    // given
    const harness = await makeHarness({ services: runtimeProbeOk() })
    await call(harness.tools, "lane_start", { key: "fix-login", placement: "web", brief: briefWithPlacement("web"), sessionID: "ses-1" })

    // when
    const first = await call(harness.tools, "lane_checkpoint", { key: "fix-login", stepId: "step-1", result: "first result" })
    const second = await call(harness.tools, "lane_checkpoint", { key: "fix-login", stepId: "step-1", result: "second result" })

    // then
    expect(first["ok"]).toBe(true)
    expect(first["appended"]).toBe(true)
    expect(second["ok"]).toBe(true)
    expect(second["appended"]).toBe(false)
    expect((second["existing"] as Record<string, unknown>)["result"]).toBe("first result")
    expect((second["record"] as Record<string, unknown>)["result"]).toBe("second result")
  })

  test("#given an unknown lane #when lane_checkpoint runs #then it refuses not_found", async () => {
    // given
    const harness = await makeHarness()

    // when
    const result = await call(harness.tools, "lane_checkpoint", { key: "ghost-lane", stepId: "step-1" })

    // then
    expect(result["ok"]).toBe(false)
    expect(result["kind"]).toBe("not_found")
  })
})

describe("lane_status reads", () => {
  test("#given one lane with reports, a checkpoint, and queued inbox mail #when lane_status runs with the key #then counts match the journal files", async () => {
    // given
    const harness = await makeHarness({ services: runtimeProbeOk() })
    await call(harness.tools, "lane_start", { key: "fix-login", placement: "web", brief: briefWithPlacement("web"), sessionID: "ses-1" })
    await call(harness.tools, "lane_report", { key: "fix-login", text: "first report" })
    await call(harness.tools, "lane_report", { key: "fix-login", text: "second report" })
    await call(harness.tools, "lane_checkpoint", { key: "fix-login", stepId: "step-1", result: "ok" })
    enqueueInbox(harness.storeDir, "fix-login", { text: "queued mail one" })
    enqueueInbox(harness.storeDir, "fix-login", { text: "queued mail two" })

    // when
    const result = await call(harness.tools, "lane_status", { key: "fix-login" })

    // then
    expect(result["ok"]).toBe(true)
    expect(result["counts"]).toEqual({ reports: 2, checkpoints: 1, inboxQueued: 2 })
    expect((result["lane"] as Record<string, unknown>)["key"]).toBe("fix-login")
  })

  test("#given two lanes in different states and one corrupt record file #when lane_status runs without a key #then summary counts by status plus corruptCount", async () => {
    // given
    const harness = await makeHarness({ services: runtimeProbeOk() })
    await call(harness.tools, "lane_start", { key: "alpha-lane", placement: "web", brief: briefWithPlacement("web"), sessionID: "ses-1" })
    await call(harness.tools, "lane_start", { key: "beta-lane", placement: "none", brief: briefWithPlacement("none") })
    await call(harness.tools, "lane_ready", { key: "alpha-lane", evidence: ["proof"] })
    const lanesDir = join(harness.storeDir, "lanes")
    mkdirSync(lanesDir, { recursive: true })
    writeFileSync(join(lanesDir, "zz-broken.json"), "{}\n", "utf8")

    // when
    const result = await call(harness.tools, "lane_status", {})

    // then
    expect(result["ok"]).toBe(true)
    expect(result["total"]).toBe(2)
    expect(result["corruptCount"]).toBe(1)
    expect(result["countsByStatus"]).toEqual({ ready: 1, waiting: 1 })
  })

  test("#given an unknown key #when lane_status runs #then it refuses not_found", async () => {
    // given
    const harness = await makeHarness()

    // when
    const result = await call(harness.tools, "lane_status", { key: "ghost-lane" })

    // then
    expect(result["ok"]).toBe(false)
    expect(result["code"]).toBe("lane_not_found")
  })

  test("#given the store files on disk #when lane files are read directly #then brief and lane record persist under dataDir/dori", async () => {
    // given
    const harness = await makeHarness({ services: runtimeProbeOk() })
    await call(harness.tools, "lane_start", { key: "fix-login", placement: "web", brief: briefWithPlacement("web"), sessionID: "ses-1" })

    // when
    const laneRaw = readFileSync(laneFilePath(harness.storeDir, "fix-login"), "utf8")
    const briefRaw = readFileSync(briefFilePath(harness.storeDir, "fix-login"), "utf8")

    // then
    expect(JSON.parse(laneRaw)["key"]).toBe("fix-login")
    expect(briefRaw).toContain("Fix the login redirect loop.")
    expect(harness.storeDir).toBe(join(harness.dataDir, "dori"))
  })
})
