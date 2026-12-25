// given / when / then
// K2 (DORI-COMPAT-PLAN section 5): gate discipline against fake gh, git, and
// reviewer ports in a tmpdir. lane_merge refuses with no receipt, on stale
// head, on empty checks, on unreadable Actions, and on failing workflow
// runs; it passes only with a receipt at the live head, a non-empty check
// list with at least one pass, and green latest pull_request runs. The
// verdict scan refuses indented verdicts. No reviewer and no gh both close
// the gate without a receipt.

import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { ToolContext, V1ToolDefinition } from "../src/kernel/host-types.ts"
import type { FeatureContext, PromptGatePort } from "../src/kernel/micro-feature.ts"
import {
  createDoriGateFeature,
  DONE_VERIFIER_SERVICE_KEY,
  ISOLATION_SERVICE_KEY,
  isTestFilePath,
  MERGE_GATE_SERVICE_KEY,
  REVIEWER_BLOCKED_TOOLS,
  REVIEWER_SERVICE_KEY,
  type ArgvRunResult,
  type DoriGateDeps,
  type ReviewRequest,
} from "../src/features/dori-gate.ts"
import { atomicWriteJson } from "../src/kernel/dori-helpers.ts"
import { makeReceipt, receiptPathFor, type GateReceipt } from "../src/features/dori-gate-core.ts"
import { createLane, getLane } from "../src/features/dori-lane-store.ts"

const toolCtx: ToolContext = { sessionID: "ses-lead", ask: async () => undefined, abort: () => {} }
const NOW = 1_700_000_000_000
const HEAD = "abc123head"
const OLD_HEAD = "old999head"
const PR = "42"
const BRANCH = "fix-login"

const tempRoots: string[] = []
afterEach(() => {
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true })
})

interface FakeGhState {
  headSha: string
  branch: string
  baseRefName: string
  ghPrState: string
  checks: unknown[]
  runs: unknown[]
  versionStatus: number
  checksThrows: boolean
  runsThrows: boolean
  mergeStatus: number
  mergeStderr: string
  calls: string[][]
}

function fakeGhState(overrides: Partial<FakeGhState> = {}): FakeGhState {
  return {
    headSha: HEAD,
    branch: BRANCH,
    baseRefName: "main",
    ghPrState: "OPEN",
    checks: [{ name: "ci", bucket: "pass", state: "SUCCESS" }],
    runs: [
      {
        databaseId: 9,
        status: "completed",
        conclusion: "success",
        workflowName: "CI",
        event: "pull_request",
        headSha: HEAD,
      },
    ],
    versionStatus: 0,
    checksThrows: false,
    runsThrows: false,
    mergeStatus: 0,
    mergeStderr: "",
    calls: [],
    ...overrides,
  }
}

function fakeGhRunner(state: FakeGhState) {
  return (argv: string[]): ArgvRunResult => {
    state.calls.push([...argv])
    if (argv[0] === "--version") {
      return state.versionStatus === 0
        ? { status: 0, stdout: "gh version 2.0.0\n" }
        : { status: state.versionStatus, stdout: "", stderr: "gh: command not found" }
    }
    if (argv[0] === "pr" && argv[1] === "view") {
      return {
        status: 0,
        stdout: JSON.stringify({
          headRefOid: state.headSha,
          headRefName: state.branch,
          baseRefName: state.baseRefName,
          state: state.ghPrState,
        }),
      }
    }
    if (argv[0] === "pr" && argv[1] === "checks") {
      if (state.checksThrows) throw new Error("checks exploded")
      return { status: 0, stdout: JSON.stringify(state.checks) }
    }
    if (argv[0] === "pr" && argv[1] === "merge") {
      return { status: state.mergeStatus, stdout: state.mergeStatus === 0 ? "Merged\n" : "", stderr: state.mergeStderr }
    }
    if (argv[0] === "run" && argv[1] === "list") {
      if (state.runsThrows) throw new Error("actions exploded")
      return { status: 0, stdout: JSON.stringify(state.runs) }
    }
    return { status: 1, stdout: "", stderr: `unexpected gh argv: ${argv.join(" ")}` }
  }
}

interface HostState {
  creates: Array<Record<string, unknown>>
  gets: string[]
  messageCalls: string[]
  injected: Array<{ sessionID: string; text: string; source: string; marker?: string }>
}

interface Harness {
  tools: Record<string, V1ToolDefinition>
  hooks: Array<{ slot: string; mode: string; handler: (...args: never[]) => unknown }>
  ctx: FeatureContext
  dataDir: string
  storeDir: string
  services: Map<string, unknown>
  gh: FakeGhState
  gitCalls: string[][]
  gitFiles: string[]
  reviewRequests: ReviewRequest[]
  feature: ReturnType<typeof createDoriGateFeature>
  host: HostState
}

interface HostReviewerOptions {
  parentRecord?: unknown
  createResult?: unknown
  messagePages?: unknown[]
  messagesImpl?: (poll: number) => unknown
}

interface HarnessOptions {
  gh?: Partial<FakeGhState>
  gitFiles?: string[]
  reviewerText?: string
  reviewerThrows?: boolean
  noReviewer?: boolean
  deps?: DoriGateDeps
  services?: Map<string, unknown>
  hostReviewer?: HostReviewerOptions
}

async function makeHarness(opts: HarnessOptions = {}): Promise<Harness> {
  const dataDir = mkdtempSync(join(tmpdir(), "dori-gate-"))
  tempRoots.push(dataDir)
  const gh = fakeGhState(opts.gh ?? {})
  const gitCalls: string[][] = []
  const gitFiles: string[] = (opts.gitFiles ?? ["src/login.ts"]).slice()
  const reviewRequests: ReviewRequest[] = []
  const services = opts.services ?? new Map<string, unknown>()
  const host: HostState = { creates: [], gets: [], messageCalls: [], injected: [] }
  const injector: PromptGatePort = {
    inject: async (input) => {
      host.injected.push({ sessionID: input.sessionID, text: input.text, source: input.source, marker: input.marker })
      return { status: "dispatched" }
    },
    isActive: async () => false,
  }
  const gitRunner = (argv: string[]): ArgvRunResult => {
    gitCalls.push([...argv])
    if (argv[0] === "diff") return { status: 0, stdout: gitFiles.join("\n") + (gitFiles.length > 0 ? "\n" : "") }
    return { status: 0, stdout: "" }
  }
  const reviewerPort =
    opts.noReviewer === true
      ? undefined
      : async (request: ReviewRequest) => {
          reviewRequests.push(request)
          if (opts.reviewerThrows === true) throw new Error("reviewer session unavailable")
          return { text: opts.reviewerText ?? "Checked the diff.\nVERDICT: PASS\n" }
        }
  const feature = createDoriGateFeature({
    ghRunner: fakeGhRunner(gh),
    gitRunner,
    now: () => NOW,
    ...(reviewerPort !== undefined ? { reviewerPort } : {}),
    ...(opts.deps ?? {}),
  })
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
  if (opts.hostReviewer !== undefined) {
    const hostOpts = opts.hostReviewer
    const sessionObj = ctx.client.session as unknown as Record<string, unknown>
    let seq = 0
    let poll = 0
    sessionObj["create"] = async (input: { body: Record<string, unknown> }): Promise<unknown> => {
      host.creates.push({ ...input.body })
      seq += 1
      return hostOpts.createResult ?? { id: `reviewer-child-${seq}` }
    }
    sessionObj["get"] = async (input: { path: { id: string } }): Promise<unknown> => {
      host.gets.push(input.path.id)
      return hostOpts.parentRecord ?? { id: input.path.id, model: { providerID: "test-provider", id: "test-model", variant: "high" } }
    }
    sessionObj["messages"] = async (input: { path: { id: string } }): Promise<unknown> => {
      host.messageCalls.push(input.path.id)
      const current = poll
      poll += 1
      if (hostOpts.messagesImpl !== undefined) return hostOpts.messagesImpl(current)
      const pages = hostOpts.messagePages ?? []
      return pages[Math.min(current, Math.max(pages.length - 1, 0))]
    }
  }
  const registration = await feature.init(ctx)
  const tools = (registration.tools ?? {}) as Record<string, V1ToolDefinition>
  const hooks = (registration.hooks ?? []) as Harness["hooks"]
  return { tools, hooks, ctx, dataDir, storeDir: join(dataDir, "dori"), services, gh, gitCalls, gitFiles, reviewRequests, feature, host }
}

async function call(tools: Record<string, V1ToolDefinition>, name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const tool = tools[name]
  if (tool === undefined) throw new Error(`tool ${name} not registered`)
  const raw: unknown = await tool.execute(args, toolCtx)
  if (raw === null || typeof raw !== "object") throw new Error(`tool ${name} returned a non-object`)
  return raw as Record<string, unknown>
}

function seedReceipt(harness: Harness, overrides: { pr?: string; headSha?: string; verdict?: "PASS" | "BLOCKED"; checks?: { name: string; state: string }[] } = {}): string {
  const pr = overrides.pr ?? PR
  const headSha = overrides.headSha ?? HEAD
  const receipt = makeReceipt({
    pr,
    headSha,
    verdict: overrides.verdict ?? "PASS",
    checks: overrides.checks ?? [{ name: "ci", state: "pass" }],
    at: NOW,
  })
  const path = receiptPathFor(harness.dataDir, pr, headSha)
  atomicWriteJson(path, receipt)
  return path
}

function registerLaneRegistryService(harness: Harness): void {
  harness.services.set("lane-registry", {
    dataDir: harness.storeDir,
    getLane: (key: string) => getLane(harness.storeDir, key),
    listLanes: () => {
      const lane = getLane(harness.storeDir, "fix-login")
      return lane !== undefined ? { lanes: [lane], corruptCount: 0 } : { lanes: [], corruptCount: 0 }
    },
  })
}

function mergeCalls(harness: Harness): string[][] {
  return harness.gh.calls.filter((argv) => argv[0] === "pr" && argv[1] === "merge")
}

describe("dori-gate registration", () => {
  test("#given the feature factory #when inspected #then name, provides, requires, and tool claims match the plan row", async () => {
    // given
    const harness = await makeHarness()

    // when
    const feature = harness.feature

    // then
    expect(feature.name).toBe("dori-gate")
    expect(feature.provides).toEqual(["merge-gate", "done-verifier"])
    expect(feature.requires).toEqual(["lane-registry"])
    expect(feature.claims?.tools).toEqual(["lane_review", "lane_merge", "lane_verify_pr", "lane_claim_done", "lane_object_done"])
    expect(Object.keys(harness.tools).sort()).toEqual(["lane_claim_done", "lane_merge", "lane_object_done", "lane_review", "lane_verify_pr"])
  })

  test("#given init #when services are read #then the done-verifier and merge-gate services are registered", async () => {
    // given
    const harness = await makeHarness()

    // when
    const verifier = harness.services.get(DONE_VERIFIER_SERVICE_KEY) as Record<string, unknown> | undefined
    const mergeGate = harness.services.get(MERGE_GATE_SERVICE_KEY) as Record<string, unknown> | undefined

    // then
    expect(typeof verifier?.["verify"]).toBe("function")
    expect(typeof mergeGate?.["merge"]).toBe("function")
    expect(typeof mergeGate?.["verify"]).toBe("function")
  })
})

describe("lane_merge refusals", () => {
  test("#given no receipt at the live head #when lane_merge runs #then MERGE_REFUSED no_receipt_at_head and gh merge is never called", async () => {
    // given
    const harness = await makeHarness()

    // when
    const result = await call(harness.tools, "lane_merge", { pr: PR, dryRun: true })

    // then
    expect(result["ok"]).toBe(false)
    expect(result["result"]).toBe("MERGE_REFUSED")
    expect(result["code"]).toBe("no_receipt_at_head")
    expect(result["headSha"]).toBe(HEAD)
    expect(mergeCalls(harness)).toHaveLength(0)
  })

  test("#given a receipt only at an old head #when lane_merge runs #then it refuses as stale (no receipt at the live head)", async () => {
    // given
    const harness = await makeHarness()
    seedReceipt(harness, { headSha: OLD_HEAD })

    // when
    const result = await call(harness.tools, "lane_merge", { pr: PR, dryRun: true })

    // then
    expect(result["ok"]).toBe(false)
    expect(result["result"]).toBe("MERGE_REFUSED")
    expect(result["code"]).toBe("no_receipt_at_head")
    expect(mergeCalls(harness)).toHaveLength(0)
  })

  test("#given receipt file content naming a different head #when lane_merge runs #then MERGE_REFUSED stale_receipt", async () => {
    // given
    const harness = await makeHarness()
    const path = receiptPathFor(harness.dataDir, PR, HEAD)
    const tampered: GateReceipt = { pr: PR, headSha: OLD_HEAD, checks: [{ name: "ci", state: "pass" }], verdict: "PASS", createdAt: new Date(NOW).toISOString() }
    atomicWriteJson(path, tampered)

    // when
    const result = await call(harness.tools, "lane_merge", { pr: PR, dryRun: true })

    // then
    expect(result["ok"]).toBe(false)
    expect(result["code"]).toBe("stale_receipt")
    expect(mergeCalls(harness)).toHaveLength(0)
  })

  test("#given a BLOCKED receipt at the live head #when lane_merge runs #then MERGE_REFUSED receipt_not_pass", async () => {
    // given
    const harness = await makeHarness()
    seedReceipt(harness, { verdict: "BLOCKED" })

    // when
    const result = await call(harness.tools, "lane_merge", { pr: PR, dryRun: true })

    // then
    expect(result["ok"]).toBe(false)
    expect(result["result"]).toBe("MERGE_REFUSED")
    expect(result["code"]).toBe("receipt_not_pass")
    expect(mergeCalls(harness)).toHaveLength(0)
  })

  test("#given a PASS receipt but an empty live check list #when lane_merge runs #then MERGE_REFUSED empty_checks", async () => {
    // given
    const harness = await makeHarness({ gh: { checks: [] } })
    seedReceipt(harness)

    // when
    const result = await call(harness.tools, "lane_merge", { pr: PR, dryRun: true })

    // then
    expect(result["ok"]).toBe(false)
    expect(result["code"]).toBe("empty_checks")
    expect(mergeCalls(harness)).toHaveLength(0)
  })

  test("#given a receipt with an empty check snapshot #when lane_merge runs #then MERGE_REFUSED empty_checks", async () => {
    // given
    const harness = await makeHarness()
    seedReceipt(harness, { checks: [] })

    // when
    const result = await call(harness.tools, "lane_merge", { pr: PR, dryRun: true })

    // then
    expect(result["ok"]).toBe(false)
    expect(result["code"]).toBe("empty_checks")
    expect(mergeCalls(harness)).toHaveLength(0)
  })

  test("#given Actions data that throws #when lane_merge runs #then MERGE_REFUSED actions_unreadable", async () => {
    // given
    const harness = await makeHarness({ gh: { runsThrows: true } })
    seedReceipt(harness)

    // when
    const result = await call(harness.tools, "lane_merge", { pr: PR, dryRun: true })

    // then
    expect(result["ok"]).toBe(false)
    expect(result["result"]).toBe("MERGE_REFUSED")
    expect(result["code"]).toBe("actions_unreadable")
    expect(String(result["error"])).toContain("actions exploded")
    expect(mergeCalls(harness)).toHaveLength(0)
  })

  test("#given a failing latest workflow run #when lane_merge runs #then MERGE_REFUSED checks_failing naming the run", async () => {
    // given
    const harness = await makeHarness({
      gh: {
        runs: [{ databaseId: 9, status: "completed", conclusion: "failure", workflowName: "CI", event: "pull_request", headSha: HEAD }],
      },
    })
    seedReceipt(harness)

    // when
    const result = await call(harness.tools, "lane_merge", { pr: PR, dryRun: true })

    // then
    expect(result["ok"]).toBe(false)
    expect(result["code"]).toBe("checks_failing")
    expect(String(result["error"])).toContain("CI")
    expect(String(result["error"])).toContain("failure")
    expect(mergeCalls(harness)).toHaveLength(0)
  })
})

describe("lane_merge happy paths", () => {
  test("#given receipt at head, green checks, green runs #when lane_merge dryRun runs #then MERGE_OK dryRun and gh merge is not called", async () => {
    // given
    const harness = await makeHarness()
    seedReceipt(harness)

    // when
    const result = await call(harness.tools, "lane_merge", { pr: PR, dryRun: true })

    // then
    expect(result["ok"]).toBe(true)
    expect(result["result"]).toBe("MERGE_OK")
    expect(result["dryRun"]).toBe(true)
    expect(result["headSha"]).toBe(HEAD)
    expect(mergeCalls(harness)).toHaveLength(0)
  })

  test("#given receipt at head, green checks, green runs #when lane_merge runs for real #then gh pr merge runs with exact match-head argv", async () => {
    // given
    const harness = await makeHarness()
    seedReceipt(harness)

    // when
    const result = await call(harness.tools, "lane_merge", { pr: PR })

    // then
    expect(result["ok"]).toBe(true)
    expect(result["result"]).toBe("MERGE_OK")
    expect(result["dryRun"]).toBe(false)
    expect(mergeCalls(harness)).toEqual([["pr", "merge", PR, "--match-head-commit", HEAD]])
  })

  test("#given a nonzero gh pr merge exit #when lane_merge runs #then MERGE_REFUSED merge_failed with truncated stderr", async () => {
    // given
    const harness = await makeHarness({ gh: { mergeStatus: 1, mergeStderr: "merge conflict in src/login.ts" } })
    seedReceipt(harness)

    // when
    const result = await call(harness.tools, "lane_merge", { pr: PR })

    // then
    expect(result["ok"]).toBe(false)
    expect(result["result"]).toBe("MERGE_REFUSED")
    expect(result["code"]).toBe("merge_failed")
    expect(String(result["error"])).toContain("merge conflict in src/login.ts")
  })
})

describe("lane_review", () => {
  test("#given a prior receipt at head and a PASS review #when lane_review runs #then the prior receipt is cleared and a PASS receipt is written at head", async () => {
    // given
    const harness = await makeHarness()
    const path = seedReceipt(harness)

    // when
    const result = await call(harness.tools, "lane_review", { pr: PR, headSha: HEAD, goal: "fix the login loop" })

    // then
    expect(result["ok"]).toBe(true)
    expect(result["verdict"]).toBe("PASS")
    expect(result["cleared"]).toBe(true)
    expect(result["priorReceiptExisted"]).toBe(true)
    expect(result["receiptWritten"]).toBe(true)
    expect(existsSync(path)).toBe(true)
    const receipt = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>
    expect(receipt["headSha"]).toBe(HEAD)
    expect(receipt["verdict"]).toBe("PASS")
    expect(receipt["checks"]).toEqual([{ name: "ci", state: "pass" }])
    expect(harness.reviewRequests).toHaveLength(1)
    expect(harness.reviewRequests[0]?.pr).toBe(PR)
    expect(harness.reviewRequests[0]?.headSha).toBe(HEAD)
    expect(harness.reviewRequests[0]?.goal).toBe("fix the login loop")
    expect(harness.reviewRequests[0]?.prompt).toContain("column zero")
  })

  test("#given no headSha argument #when lane_review runs #then the live head from gh pins the receipt", async () => {
    // given
    const harness = await makeHarness()

    // when
    const result = await call(harness.tools, "lane_review", { pr: PR })

    // then
    expect(result["ok"]).toBe(true)
    expect(result["headSha"]).toBe(HEAD)
    expect(existsSync(receiptPathFor(harness.dataDir, PR, HEAD))).toBe(true)
  })

  test("#given a prior receipt and a BLOCKED verdict #when lane_review runs #then no receipt remains and the verdict is reported", async () => {
    // given
    const harness = await makeHarness({ reviewerText: "Needs work.\nVERDICT: BLOCKED\n" })
    const path = seedReceipt(harness)

    // when
    const result = await call(harness.tools, "lane_review", { pr: PR, headSha: HEAD })

    // then
    expect(result["ok"]).toBe(false)
    expect(result["verdict"]).toBe("BLOCKED")
    expect(result["receiptWritten"]).toBe(false)
    expect(result["cleared"]).toBe(true)
    expect(existsSync(path)).toBe(false)
  })

  test("#given an indented verdict line #when lane_review runs #then it refuses indented_verdict and writes no receipt", async () => {
    // given
    const harness = await makeHarness({ reviewerText: "Looks fine.\n  VERDICT: PASS\n" })

    // when
    const result = await call(harness.tools, "lane_review", { pr: PR, headSha: HEAD })

    // then
    expect(result["ok"]).toBe(false)
    expect(result["code"]).toBe("indented_verdict")
    expect(result["receiptWritten"]).toBe(false)
    expect(existsSync(receiptPathFor(harness.dataDir, PR, HEAD))).toBe(false)
  })

  test("#given no reviewer port and no review service #when lane_review runs #then reviewer_unavailable, no receipt, gate closed", async () => {
    // given
    const harness = await makeHarness({ noReviewer: true })

    // when
    const result = await call(harness.tools, "lane_review", { pr: PR, headSha: HEAD })

    // then
    expect(result["ok"]).toBe(false)
    expect(result["code"]).toBe("reviewer_unavailable")
    expect(String(result["error"])).toContain("reviewer unavailable")
    expect(result["receiptWritten"]).toBe(false)
    expect(existsSync(receiptPathFor(harness.dataDir, PR, HEAD))).toBe(false)
  })

  test("#given a reviewer port that throws #when lane_review runs #then reviewer_unavailable and no receipt", async () => {
    // given
    const harness = await makeHarness({ reviewerThrows: true })

    // when
    const result = await call(harness.tools, "lane_review", { pr: PR, headSha: HEAD })

    // then
    expect(result["ok"]).toBe(false)
    expect(result["code"]).toBe("reviewer_unavailable")
    expect(existsSync(receiptPathFor(harness.dataDir, PR, HEAD))).toBe(false)
  })

  test("#given a laneKey naming a missing lane #when lane_review runs #then lane_not_found and the reviewer is never called", async () => {
    // given
    const harness = await makeHarness()
    registerLaneRegistryService(harness)

    // when
    const result = await call(harness.tools, "lane_review", { pr: PR, headSha: HEAD, laneKey: "ghost-lane" })

    // then
    expect(result["ok"]).toBe(false)
    expect(result["code"]).toBe("lane_not_found")
    expect(harness.reviewRequests).toHaveLength(0)
  })
})

function assistantPage(text: string, finish: string, extraInfo: Record<string, unknown> = {}): unknown {
  return [{ info: { role: "assistant", finish, ...extraInfo }, parts: [{ type: "text", text }] }]
}

describe("lane_review default host reviewer", () => {
  test("#given no deps port and no review service but a host that can create sessions #when lane_review runs #then a dori-reviewer child inherits the parent model, receives the review prompt, and PASS writes a receipt", async () => {
    // given
    const harness = await makeHarness({
      noReviewer: true,
      hostReviewer: { messagePages: [assistantPage("Checked the diff.\nVERDICT: PASS\n", "stop")] },
    })

    // when
    const result = await call(harness.tools, "lane_review", { pr: PR, headSha: HEAD, goal: "fix the login loop" })

    // then
    expect(result["ok"]).toBe(true)
    expect(result["verdict"]).toBe("PASS")
    expect(result["reviewerSource"]).toBe("default")
    expect(result["receiptWritten"]).toBe(true)
    expect(existsSync(receiptPathFor(harness.dataDir, PR, HEAD))).toBe(true)
    expect(harness.host.gets).toEqual(["ses-lead"])
    expect(harness.host.creates).toHaveLength(1)
    expect(harness.host.creates[0]).toMatchObject({
      title: `review:${PR}@${HEAD.slice(0, 8)}`,
      parentID: "ses-lead",
      agent: "dori-reviewer",
      model: { providerID: "test-provider", id: "test-model", variant: "high" },
    })
    expect(harness.host.injected).toHaveLength(1)
    expect(harness.host.injected[0]?.sessionID).toBe("reviewer-child-1")
    expect(harness.host.injected[0]?.source).toBe("dori-gate")
    expect(harness.host.injected[0]?.marker).toBe(`dori-review:${PR}`)
    expect(harness.host.injected[0]?.text).toContain(HEAD)
    expect(harness.host.injected[0]?.text).toContain("VERDICT: PASS")
    expect(harness.host.injected[0]?.text).toContain("VERDICT: BLOCKED")
    expect(harness.host.messageCalls).toEqual(["reviewer-child-1"])
  })

  test("#given a default reviewer already built by a first review #when lane_review runs again #then the second call resolves through the registered service", async () => {
    // given
    const harness = await makeHarness({
      noReviewer: true,
      hostReviewer: { messagePages: [assistantPage("Checked.\nVERDICT: PASS\n", "stop")] },
    })

    // when
    const first = await call(harness.tools, "lane_review", { pr: PR, headSha: HEAD })
    const second = await call(harness.tools, "lane_review", { pr: PR, headSha: HEAD })

    // then
    expect(first["reviewerSource"]).toBe("default")
    expect(second["ok"]).toBe(true)
    expect(second["reviewerSource"]).toBe("service")
    expect(typeof (harness.services.get(REVIEWER_SERVICE_KEY) as Record<string, unknown> | undefined)?.["review"]).toBe("function")
    expect(harness.host.creates).toHaveLength(2)
  })

  test("#given an injected deps reviewer port and a registered service and a capable host #when lane_review runs #then deps wins and no child session is created", async () => {
    // given
    let serviceCalls = 0
    const services = new Map<string, unknown>([
      [REVIEWER_SERVICE_KEY, { review: async () => { serviceCalls += 1; return { text: "service\nVERDICT: PASS\n" } } }],
    ])
    let depsCalls = 0
    const harness = await makeHarness({
      services,
      hostReviewer: { messagePages: [assistantPage("host\nVERDICT: PASS\n", "stop")] },
      deps: {
        reviewerPort: async () => {
          depsCalls += 1
          return { text: "deps\nVERDICT: PASS\n" }
        },
      },
    })

    // when
    const result = await call(harness.tools, "lane_review", { pr: PR, headSha: HEAD })

    // then
    expect(result["ok"]).toBe(true)
    expect(result["reviewerSource"]).toBe("deps")
    expect(depsCalls).toBe(1)
    expect(serviceCalls).toBe(0)
    expect(harness.host.creates).toHaveLength(0)
    expect(harness.reviewRequests).toHaveLength(0)
  })

  test("#given a registered reviewer service and a capable host but no deps port #when lane_review runs #then the service wins and no child session is created", async () => {
    // given
    let serviceCalls = 0
    const services = new Map<string, unknown>([
      [REVIEWER_SERVICE_KEY, { review: async () => { serviceCalls += 1; return { text: "service\nVERDICT: PASS\n" } } }],
    ])
    const harness = await makeHarness({
      noReviewer: true,
      services,
      hostReviewer: { messagePages: [assistantPage("host\nVERDICT: PASS\n", "stop")] },
    })

    // when
    const result = await call(harness.tools, "lane_review", { pr: PR, headSha: HEAD })

    // then
    expect(result["ok"]).toBe(true)
    expect(result["reviewerSource"]).toBe("service")
    expect(serviceCalls).toBe(1)
    expect(harness.host.creates).toHaveLength(0)
  })

  test("#given an isolation service with a review method and a capable host but no deps port or reviewer service #when lane_review runs #then isolation wins over the default reviewer", async () => {
    // given
    let isolationCalls = 0
    const services = new Map<string, unknown>([
      [ISOLATION_SERVICE_KEY, { review: async () => { isolationCalls += 1; return { text: "isolation\nVERDICT: PASS\n" } } }],
    ])
    const harness = await makeHarness({
      noReviewer: true,
      services,
      hostReviewer: { messagePages: [assistantPage("host\nVERDICT: PASS\n", "stop")] },
    })

    // when
    const result = await call(harness.tools, "lane_review", { pr: PR, headSha: HEAD })

    // then
    expect(result["ok"]).toBe(true)
    expect(result["reviewerSource"]).toBe("isolation")
    expect(isolationCalls).toBe(1)
    expect(harness.host.creates).toHaveLength(0)
  })

  test("#given a host client without session.create #when lane_review runs #then reviewer_unavailable is preserved, no receipt, and the reviewer slot stays unregistered", async () => {
    // given
    const harness = await makeHarness({ noReviewer: true })

    // when
    const result = await call(harness.tools, "lane_review", { pr: PR, headSha: HEAD })

    // then
    expect(result["ok"]).toBe(false)
    expect(result["code"]).toBe("reviewer_unavailable")
    expect(String(result["error"])).toContain("client.session.create is not a function")
    expect(result["receiptWritten"]).toBe(false)
    expect(existsSync(receiptPathFor(harness.dataDir, PR, HEAD))).toBe(false)
    expect(harness.services.get(REVIEWER_SERVICE_KEY)).toBeUndefined()
  })

  test("#given a reviewer child whose assistant never finishes #when the poll budget exhausts #then lane_review refuses as outcome_unknown and writes no receipt", async () => {
    // given
    const sleeps: number[] = []
    const harness = await makeHarness({
      noReviewer: true,
      hostReviewer: { messagePages: [[{ info: { role: "assistant" }, parts: [{ type: "text", text: "still working" }] }]] },
      deps: { sleep: async (ms) => { sleeps.push(ms) }, maxPolls: 2, pollIntervalMs: 7 },
    })

    // when
    const result = await call(harness.tools, "lane_review", { pr: PR, headSha: HEAD })

    // then
    expect(result["ok"]).toBe(false)
    expect(result["code"]).toBe("reviewer_unavailable")
    expect(String(result["error"])).toContain("outcome_unknown")
    expect(result["receiptWritten"]).toBe(false)
    expect(existsSync(receiptPathFor(harness.dataDir, PR, HEAD))).toBe(false)
    expect(harness.host.messageCalls).toEqual(["reviewer-child-1", "reviewer-child-1"])
    expect(sleeps).toEqual([7])
  })

  test("#given a first poll finishing with tool-calls and time.completed, then a stop with the verdict #when lane_review runs #then the preamble is pending, polling continues, and PASS writes a receipt", async () => {
    // given
    const sleeps: number[] = []
    const harness = await makeHarness({
      noReviewer: true,
      hostReviewer: {
        messagePages: [
          assistantPage("I will inspect the diff first", "tool-calls", { time: { completed: 42 } }),
          assistantPage("Checked.\nVERDICT: PASS\n", "stop", { time: { completed: 43 } }),
        ],
      },
      deps: { sleep: async (ms) => { sleeps.push(ms) }, maxPolls: 5, pollIntervalMs: 3 },
    })

    // when
    const result = await call(harness.tools, "lane_review", { pr: PR, headSha: HEAD })

    // then
    expect(result["ok"]).toBe(true)
    expect(result["verdict"]).toBe("PASS")
    expect(result["receiptWritten"]).toBe(true)
    expect(existsSync(receiptPathFor(harness.dataDir, PR, HEAD))).toBe(true)
    expect(harness.host.messageCalls).toEqual(["reviewer-child-1", "reviewer-child-1"])
    expect(sleeps).toEqual([3])
  })

  test("#given a reviewer child ending in a tool-calls finish on every poll #when the poll budget exhausts #then the review refuses outcome_unknown with no receipt", async () => {
    // given
    const harness = await makeHarness({
      noReviewer: true,
      hostReviewer: { messagePages: [assistantPage("still calling tools", "Tool_Calls", { time: { completed: 42 } })] },
      deps: { sleep: async () => {}, maxPolls: 3, pollIntervalMs: 1 },
    })

    // when
    const result = await call(harness.tools, "lane_review", { pr: PR, headSha: HEAD })

    // then
    expect(result["ok"]).toBe(false)
    expect(String(result["error"])).toContain("outcome_unknown")
    expect(existsSync(receiptPathFor(harness.dataDir, PR, HEAD))).toBe(false)
    expect(harness.host.messageCalls).toHaveLength(3)
  })
})

describe("reviewer session tool guard", () => {
  async function reviewerHarness(): Promise<{ harness: Harness; childID: string; guard: (...args: never[]) => unknown }> {
    const harness = await makeHarness({
      noReviewer: true,
      hostReviewer: { messagePages: [assistantPage("Checked.\nVERDICT: PASS\n", "stop")] },
    })
    const result = await call(harness.tools, "lane_review", { pr: PR, headSha: HEAD })
    if (result["ok"] !== true) throw new Error(`setup review failed: ${JSON.stringify(result)}`)
    const guardHook = harness.hooks.find((hook) => hook.slot === "tool.before")
    if (guardHook === undefined) throw new Error("tool.before guard hook not registered")
    return { harness, childID: "reviewer-child-1", guard: guardHook.handler }
  }

  test("#given every blocked tool name #when called inside the reviewer session #then the guard throws naming the tool", async () => {
    // given
    const { childID, guard } = await reviewerHarness()

    // when / then
    for (const toolID of REVIEWER_BLOCKED_TOOLS) {
      await expect(guard({ tool: toolID, sessionID: childID } as never, {} as never)).rejects.toThrow(toolID)
    }
    expect(REVIEWER_BLOCKED_TOOLS).toContain("isolated_spawn")
    expect(REVIEWER_BLOCKED_TOOLS).toContain("lane_merge")
    expect(REVIEWER_BLOCKED_TOOLS).not.toContain("bash")
    expect(REVIEWER_BLOCKED_TOOLS).not.toContain("lane_verify_pr")
  })

  test("#given read-only inspection tools #when called inside the reviewer session #then the guard allows them", async () => {
    // given
    const { childID, guard } = await reviewerHarness()

    // when / then
    for (const toolID of ["read", "grep", "glob", "bash", "lane_verify_pr"]) {
      await expect(guard({ tool: toolID, sessionID: childID } as never, {} as never)).resolves.toBeUndefined()
    }
  })

  test("#given a blocked tool in the main session #when the guard runs #then it allows the call untouched", async () => {
    // given
    const { guard } = await reviewerHarness()

    // when / then
    await expect(guard({ tool: "edit", sessionID: "ses-lead" } as never, {} as never)).resolves.toBeUndefined()
    await expect(guard({ tool: "lane_merge", sessionID: "ses-lead" } as never, {} as never)).resolves.toBeUndefined()
  })
})

describe("gh absence", () => {
  test("#given gh --version failing #when lane_review and lane_merge run #then both refuse naming gh and write no receipt", async () => {
    // given
    const harness = await makeHarness({ gh: { versionStatus: 1 } })

    // when
    const review = await call(harness.tools, "lane_review", { pr: PR, headSha: HEAD })
    const merge = await call(harness.tools, "lane_merge", { pr: PR, dryRun: true })

    // then
    expect(review["ok"]).toBe(false)
    expect(review["code"]).toBe("gh_unavailable")
    expect(String(review["error"])).toContain("gh")
    expect(merge["ok"]).toBe(false)
    expect(merge["result"]).toBe("MERGE_REFUSED")
    expect(merge["code"]).toBe("gh_unavailable")
    expect(String(merge["error"])).toContain("gh")
    expect(existsSync(receiptPathFor(harness.dataDir, PR, HEAD))).toBe(false)
    expect(harness.reviewRequests).toHaveLength(0)
  })
})

describe("lane_verify_pr", () => {
  test("#given the test-file heuristic table #when paths are classified #then only real test paths match", () => {
    // given
    const table: [string, boolean][] = [
      ["src/login.test.ts", true],
      ["src/login.spec.ts", true],
      ["src/widget.test", true],
      ["test/login.ts", true],
      ["tests/unit/login.ts", true],
      ["spec/login.ts", true],
      ["src/__tests__/login.ts", true],
      ["src/login.ts", false],
      ["src/latest.ts", false],
      ["src/contest.ts", false],
      ["src/testament.ts", false],
    ]

    // when
    const results = table.map(([path]) => isTestFilePath(path))

    // then
    expect(results).toEqual(table.map(([, expected]) => expected))
  })

  test("#given a diff with a test change #when lane_verify_pr runs #then identity fields and hasTestChange true are reported", async () => {
    // given
    const harness = await makeHarness({ gitFiles: ["src/login.ts", "test/login.test.ts"] })

    // when
    const result = await call(harness.tools, "lane_verify_pr", { pr: PR })

    // then
    expect(result["ok"]).toBe(true)
    expect(result["headSha"]).toBe(HEAD)
    expect(result["branch"]).toBe(BRANCH)
    expect(result["baseRefName"]).toBe("main")
    expect(result["hasTestChange"]).toBe(true)
    expect(result["testFiles"]).toEqual(["test/login.test.ts"])
    expect(result["changedFiles"]).toEqual(["src/login.ts", "test/login.test.ts"])
    expect(result["checksSummary"]).toMatchObject({ total: 1, passed: 1 })
    expect(harness.gitCalls).toContainEqual(["diff", "--name-only", `main...${HEAD}`])
  })

  test("#given a diff without a test change #when lane_verify_pr runs #then hasTestChange is false", async () => {
    // given
    const harness = await makeHarness({ gitFiles: ["src/login.ts", "src/session.ts"] })

    // when
    const result = await call(harness.tools, "lane_verify_pr", { pr: PR })

    // then
    expect(result["ok"]).toBe(true)
    expect(result["hasTestChange"]).toBe(false)
    expect(result["testFiles"]).toEqual([])
  })
})

describe("lane_claim_done", () => {
  test("#given a lane in the direct store and no registry service #when lane_claim_done runs #then a claim record with settlerDueAt is written via the store fallback", async () => {
    // given
    const harness = await makeHarness()
    createLane(harness.storeDir, { key: "fix-login", placement: "web", status: "ready" }, { now: NOW })

    // when
    const result = await call(harness.tools, "lane_claim_done", { key: "fix-login", evidence: ["bun test passed"] })

    // then
    expect(result["ok"]).toBe(true)
    expect(result["laneRegistrySource"]).toBe("store")
    expect(result["settlerDueAt"]).toBe(NOW + 5 * 60_000)
    expect(result["laneStatus"]).toBe("done-claimed")
    expect(result["laneStatusUpdated"]).toBe(true)
    const claimPath = join(harness.dataDir, "dori", "claims", "fix-login.json")
    expect(existsSync(claimPath)).toBe(true)
    const claim = JSON.parse(readFileSync(claimPath, "utf8")) as Record<string, unknown>
    expect(claim["key"]).toBe("fix-login")
    expect(claim["claimedAt"]).toBe(NOW)
    expect(claim["evidence"]).toEqual(["bun test passed"])
    expect(claim["laneStatus"]).toBe("done-claimed")
    expect(claim["settlerDueAt"]).toBe(NOW + 5 * 60_000)
    expect(getLane(harness.storeDir, "fix-login")?.status).toBe("done-claimed")
  })

  test("#given a lane only reachable through the lane-registry service #when lane_claim_done runs #then the claim resolves via the service", async () => {
    // given
    const harness = await makeHarness()
    createLane(harness.storeDir, { key: "fix-login", placement: "web", status: "ready" }, { now: NOW })
    registerLaneRegistryService(harness)

    // when
    const result = await call(harness.tools, "lane_claim_done", { key: "fix-login" })

    // then
    expect(result["ok"]).toBe(true)
    expect(result["laneRegistrySource"]).toBe("service")
    expect(existsSync(join(harness.dataDir, "dori", "claims", "fix-login.json"))).toBe(true)
  })

  test("#given an unknown lane with a registry service present #when lane_claim_done runs #then lane_not_found", async () => {
    // given
    const harness = await makeHarness()
    registerLaneRegistryService(harness)

    // when
    const result = await call(harness.tools, "lane_claim_done", { key: "ghost-lane" })

    // then
    expect(result["ok"]).toBe(false)
    expect(result["code"]).toBe("lane_not_found")
  })

  test("#given no registry service and no store lane #when lane_claim_done runs #then lane_registry_missing naming lane-registry", async () => {
    // given
    const harness = await makeHarness()

    // when
    const result = await call(harness.tools, "lane_claim_done", { key: "ghost-lane" })

    // then
    expect(result["ok"]).toBe(false)
    expect(result["code"]).toBe("lane_registry_missing")
    expect(String(result["error"])).toContain("lane-registry")
  })
})

describe("lane_object_done", () => {
  function fakePorts() {
    return {
      prState: async () => ({ state: "merged" }),
      commandRun: async (argv: string[]) => ({ exitCode: argv.includes("boom") ? 1 : 0 }),
      fileExists: async (path: string) => path === "REPORT.md",
      urlFetch: async () => ({ ok: true, status: 200 }),
    }
  }

  test("#given a done contract whose signals all pass live #when lane_object_done runs #then verified true and an object_done claim is written", async () => {
    // given
    const harness = await makeHarness({ deps: { ports: fakePorts() } })
    createLane(
      harness.storeDir,
      { key: "fix-login", placement: "web", status: "ready", doneContract: "Done = merged: 42\nDone = file: REPORT.md" },
      { now: NOW },
    )

    // when
    const result = await call(harness.tools, "lane_object_done", { key: "fix-login" })

    // then
    expect(result["ok"]).toBe(true)
    expect(result["verified"]).toBe(true)
    expect(result["results"]).toHaveLength(2)
    const claimPath = join(harness.dataDir, "dori", "claims", "fix-login.json")
    expect(existsSync(claimPath)).toBe(true)
    const claim = JSON.parse(readFileSync(claimPath, "utf8")) as Record<string, unknown>
    expect(claim["source"]).toBe("object_done")
    expect(result["settlerDueAt"]).toBe(NOW + 5 * 60_000)
  })

  test("#given a command signal exiting nonzero #when lane_object_done runs #then ok false with the command reason and no claim", async () => {
    // given
    const harness = await makeHarness({ deps: { ports: fakePorts() } })
    createLane(
      harness.storeDir,
      { key: "fix-login", placement: "web", status: "ready", doneContract: "Done = command: bun test boom" },
      { now: NOW },
    )

    // when
    const result = await call(harness.tools, "lane_object_done", { key: "fix-login" })

    // then
    expect(result["ok"]).toBe(false)
    expect(result["verified"]).toBe(false)
    const results = result["results"] as Record<string, unknown>[]
    expect(results[0]?.["ok"]).toBe(false)
    expect(String(results[0]?.["reason"])).toContain("command_exit_nonzero")
    expect(existsSync(join(harness.dataDir, "dori", "claims", "fix-login.json"))).toBe(false)
  })

  test("#given a prState port that throws #when lane_object_done runs #then the signal fails as port_unavailable", async () => {
    // given
    const harness = await makeHarness({
      deps: {
        ports: {
          prState: async () => {
            throw new Error("gh exploded")
          },
        },
      },
    })
    createLane(
      harness.storeDir,
      { key: "fix-login", placement: "web", status: "ready", doneContract: "Done = merged: 42" },
      { now: NOW },
    )

    // when
    const result = await call(harness.tools, "lane_object_done", { key: "fix-login" })

    // then
    expect(result["ok"]).toBe(false)
    const results = result["results"] as Record<string, unknown>[]
    expect(String(results[0]?.["reason"])).toStartWith("port_unavailable:")
    expect(String(results[0]?.["reason"])).toContain("gh exploded")
  })

  test("#given a lane with no done contract #when lane_object_done runs #then no_done_contract", async () => {
    // given
    const harness = await makeHarness({ deps: { ports: fakePorts() } })
    createLane(harness.storeDir, { key: "fix-login", placement: "web", status: "ready" }, { now: NOW })

    // when
    const result = await call(harness.tools, "lane_object_done", { key: "fix-login" })

    // then
    expect(result["ok"]).toBe(false)
    expect(result["code"]).toBe("no_done_contract")
  })

  test("#given malformed Done lines #when lane_object_done runs #then done_contract_problems lists the problems", async () => {
    // given
    const harness = await makeHarness({ deps: { ports: fakePorts() } })
    createLane(
      harness.storeDir,
      { key: "fix-login", placement: "web", status: "ready", doneContract: "Done = bogus: 42" },
      { now: NOW },
    )

    // when
    const result = await call(harness.tools, "lane_object_done", { key: "fix-login" })

    // then
    expect(result["ok"]).toBe(false)
    expect(result["code"]).toBe("done_contract_problems")
    expect(result["problems"]).toHaveLength(1)
  })
})

describe("dori-gate.done-verifier service", () => {
  type VerifyFn = (input: { key?: string; doneContract?: string; lane?: Record<string, unknown> }) => Promise<Record<string, unknown>>

  test("#given a passing contract #when verify runs #then ok and verified are both true (dori-lanes accepts either)", async () => {
    // given
    const harness = await makeHarness({
      deps: {
        ports: {
          prState: async () => ({ state: "merged" }),
        },
      },
    })
    const verifier = harness.services.get(DONE_VERIFIER_SERVICE_KEY) as { verify: VerifyFn }

    // when
    const result = await verifier.verify({ key: "fix-login", doneContract: "Done = merged: 42", lane: { key: "fix-login", doneContract: "Done = merged: 42" } })

    // then
    expect(result["ok"]).toBe(true)
    expect(result["verified"]).toBe(true)
    expect(result["results"]).toHaveLength(1)
  })

  test("#given a failing command signal #when verify runs #then ok and verified are both false", async () => {
    // given
    const harness = await makeHarness({
      deps: {
        ports: {
          commandRun: async () => ({ exitCode: 3 }),
        },
      },
    })
    const verifier = harness.services.get(DONE_VERIFIER_SERVICE_KEY) as { verify: VerifyFn }

    // when
    const result = await verifier.verify({ key: "fix-login", doneContract: "Done = command: bun test", lane: { key: "fix-login" } })

    // then
    expect(result["ok"]).toBe(false)
    expect(result["verified"]).toBe(false)
  })

  test("#given only a lane carrying the contract #when verify runs #then the lane contract is used", async () => {
    // given
    const harness = await makeHarness({
      deps: {
        ports: {
          fileExists: async () => true,
        },
      },
    })
    const verifier = harness.services.get(DONE_VERIFIER_SERVICE_KEY) as { verify: VerifyFn }

    // when
    const result = await verifier.verify({ key: "fix-login", lane: { key: "fix-login", doneContract: "Done = file: REPORT.md" } })

    // then
    expect(result["ok"]).toBe(true)
    expect(result["verified"]).toBe(true)
  })
})
