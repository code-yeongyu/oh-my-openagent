// dori-lanes (DORI-COMPAT-PLAN 2.2 dori-lanes row, 2.3 orchestration/memory
// rows, 2.4 lane-gate/lane-ledger/host-guard rows, 3.3 W2, 5 K1, 7 W2 exit).
// Owns the lane registry files through dori-lane-store.ts: lane_start with
// the placement gate, brief footer, lessons injection and backing task,
// lane_report/lane_ready/lane_done/lane_checkpoint journal verbs, and
// lane_status reads. Prompt delivery goes only through ctx.injector.
//
// Soft services are probed at CALL time through ctx.services (deps-injected
// ports win). Absence is reported with labelled fields, never an init
// failure and never fake success:
//   - "session-runtime" (lane-runtime SessionRuntimePort): probe({sessionID})
//     resolving to a record with ok:true confirms startup.
//   - "task-ledger" (orchestration TaskLedger): create({title,prompt,
//     sessionID?}) resolving to a record with string id registers the
//     backing task. createTask is accepted as an alias method name.
//   - "memory" (memory MemoryEnginePort): list(agentID) records tagged
//     "lesson"; a record is global when scope==="global" or its tags include
//     "global", otherwise repo-scoped. A duck listLessons(scope) returning
//     records for scope "global" or "repo" is also accepted.
//   - "dori-watchers.guard" (dori-watchers lane, W3b): a function, or an
//     object with canLaunch/can_launch/check, called with
//     {key, placement, sessionID?, goal?}. Explicit false, ok:false or
//     allowed:false refuses the start; any other result allows it.
//   - "dori-gate.done-verifier" (dori-gate lane, W3a): a function, or an
//     object with verify/verifyDone/check, called with
//     {key, doneContract, lane}. Explicit false, ok:false, verified:false
//     or allowed:false refuses lane_done; absent means evidence-only done
//     with doneContractVerified:false.
// Placement grammar: the brief must carry a line matching
// /^Placement:\s*(\S+)\s*$/m whose value equals the placement argument, and
// the argument must be one of LANE_PLACEMENTS. The first Placement line in
// the brief governs. Reserved keys "lead" and "duty" can never start a lane.
// Startup verdicts (STARTUP_OK/STARTUP_NO_GOAL/STARTUP_ERROR subset):
// no sessionID -> STARTUP_NO_GOAL; session probe ok -> STARTUP_OK; session
// probe failed -> STARTUP_ERROR; runtime absent -> STARTUP_NO_GOAL when no
// goal was given, else STARTUP_ERROR (goal cannot be confirmed), always
// labelled runtimeAbsent:true.

import { spawnSync } from "node:child_process"
import { join } from "node:path"
import type { V1ToolDefinition } from "../kernel/host-types.ts"
import { DoriSdkError } from "../kernel/dori-helpers.ts"
import { defineFeature, type FeatureContext, type MicroFeature } from "../kernel/micro-feature.ts"
import { loadPromptDir } from "../prompts/ultrawork-prompts.ts"
import {
  appendCheckpoint,
  appendReport,
  briefFilePath,
  createLane,
  getLane,
  LANE_PLACEMENTS,
  listInbox,
  listLanes,
  readBrief,
  readCheckpoints,
  readReports,
  updateLaneStatus,
  validateLaneKey,
  writeBrief,
  type LaneRecord,
} from "./dori-lane-store.ts"

export const DORI_LANE_TOOLS = ["lane_start", "lane_status", "lane_report", "lane_ready", "lane_done", "lane_checkpoint"] as const
export const DORI_LANE_AGENTS = ["dori-lead", "dori-reviewer"] as const
export const RESERVED_LANE_KEYS = ["lead", "duty"] as const
export const SESSION_RUNTIME_SERVICE_KEY = "session-runtime"
export const TASK_LEDGER_SERVICE_KEY = "task-ledger"
export const MEMORY_SERVICE_KEY = "memory"
export const GUARD_SERVICE_KEY = "dori-watchers.guard"
export const DONE_VERIFIER_SERVICE_KEY = "dori-gate.done-verifier"
export const LANE_REGISTRY_SERVICE_KEY = "lane-registry"
export const BRIEF_STORE_SERVICE_KEY = "brief-store"
export const DORI_PROMPTS_SERVICE_KEY = "dori-prompts"
export const MAX_GLOBAL_LESSONS = 4
export const MAX_REPO_LESSONS = 8
export const PLACEMENT_LINE_PATTERN = /^Placement:\s*(\S+)\s*$/m

export interface GitRunResult {
  status: number
  stdout: string
  stderr?: string
}

export type GitRunner = (argv: string[], opts: { cwd: string }) => GitRunResult | Promise<GitRunResult>

/** Inline prompt fallbacks, used when no asset or injected prompt is present.
 * The text matches the agent descriptions exactly, so the fallback keeps the
 * pre-asset registration shape apart from the added prompt field. */
export const DORI_LEAD_PROMPT_FALLBACK =
  "Dori lead agent. Owns the lane board: starts lanes with placement-gated briefs, reads lane_status, drives ready/done gates, and keeps the backlog moving."
export const DORI_REVIEWER_PROMPT_FALLBACK =
  "Dori reviewer agent. Read-only verdict role: inspects lane evidence and reports, never starts or mutates lanes."

export interface DoriLanePromptOverrides {
  lead?: string
  review?: string
  laneFooter?: string
  duty?: string
  nudge?: string
}

export interface DoriLanesDeps {
  gitRunner?: GitRunner
  now?: () => number
  cwd?: string
  runtimePort?: unknown
  taskLedger?: unknown
  lessonsPort?: unknown
  guardFn?: unknown
  doneVerifier?: unknown
  /** Assets root for loadPromptDir (the `assets` dir holding `prompts/`).
   * Omitted means the root resolved from the prompts loader module. */
  promptsRoot?: string
  /** Prompt text overrides; wins over loaded assets. Used by tests/fakes. */
  prompts?: DoriLanePromptOverrides
}

type AnyFn = (this: unknown, ...args: unknown[]) => unknown

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function isObjectLike(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object"
}

function getFn(obj: unknown, names: readonly string[]): AnyFn | undefined {
  if (!isObjectLike(obj)) return undefined
  for (const name of names) {
    const value = (obj as Record<string, unknown>)[name]
    if (typeof value === "function") return value as unknown as AnyFn
  }
  return undefined
}

function str(args: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = args[key]
    if (typeof value === "string" && value.trim() !== "") return value.trim()
  }
  return undefined
}

function errorText(err: unknown): string {
  if (err instanceof Error) return err.message
  if (typeof err === "string" && err !== "") return err
  return String(err)
}

function refusal(fields: Record<string, unknown>): Record<string, unknown> {
  return { ok: false, ...fields }
}

function fromError(err: unknown): Record<string, unknown> {
  if (err instanceof DoriSdkError) {
    return refusal({
      error: err.message,
      kind: err.kind,
      code: err.code,
      hint: err.hint,
      retryable: err.retryable,
      ...(err.details !== undefined ? { details: err.details } : {}),
    })
  }
  return refusal({
    error: errorText(err),
    kind: "wrong_state",
    code: "lane_error",
    hint: "Check the lane state and arguments, then retry.",
    retryable: false,
  })
}

function usageRefusal(error: string, code: string, hint: string, extra?: Record<string, unknown>): Record<string, unknown> {
  return refusal({ error, kind: "usage", code, hint, retryable: false, ...(extra ?? {}) })
}

function explicitDenial(result: unknown, denialKeys: readonly string[]): boolean {
  if (result === false) return true
  if (!isRecord(result)) return false
  for (const key of denialKeys) {
    if (result[key] === false) return true
  }
  return false
}

function evidenceField(
  args: Record<string, unknown>,
  required: boolean,
): { ok: true; evidence?: string[] } | { ok: false; result: Record<string, unknown> } {
  const raw = args["evidence"]
  if (raw === undefined) {
    if (required) {
      return {
        ok: false,
        result: usageRefusal("evidence is required and must be a non-empty array of strings", "evidence_required", "Pass evidence as a non-empty list of concrete proof strings."),
      }
    }
    return { ok: true }
  }
  if (!Array.isArray(raw) || raw.some((entry) => typeof entry !== "string" || entry.trim() === "")) {
    return {
      ok: false,
      result: usageRefusal("evidence must be an array of non-empty strings", "evidence_invalid", "Pass evidence as a list of non-empty strings."),
    }
  }
  const evidence = raw.filter((entry): entry is string => typeof entry === "string").map((entry) => entry.trim())
  if (required && evidence.length === 0) {
    return {
      ok: false,
      result: usageRefusal("evidence is required and must be a non-empty array of strings", "evidence_required", "Pass evidence as a non-empty list of concrete proof strings."),
    }
  }
  return { ok: true, evidence }
}

function defaultGitRunner(argv: string[], opts: { cwd: string }): GitRunResult {
  try {
    const res = spawnSync("git", argv, { cwd: opts.cwd, encoding: "utf8" })
    if (res.error !== undefined) return { status: 1, stdout: "", stderr: res.error.message }
    return { status: res.status ?? 1, stdout: typeof res.stdout === "string" ? res.stdout : "", stderr: typeof res.stderr === "string" ? res.stderr : undefined }
  } catch (err) {
    return { status: 1, stdout: "", stderr: errorText(err) }
  }
}

interface LessonLine {
  text: string
  global: boolean
}

function lessonText(record: unknown): string | undefined {
  if (typeof record === "string") return record.trim() !== "" ? record.trim() : undefined
  if (!isRecord(record)) return undefined
  for (const key of ["text", "lesson", "content", "title"] as const) {
    const value = record[key]
    if (typeof value === "string" && value.trim() !== "") return value.trim()
  }
  return undefined
}

function lessonScope(record: unknown, fallbackGlobal: boolean): boolean {
  if (!isRecord(record)) return fallbackGlobal
  if (record["scope"] === "global") return true
  if (record["scope"] === "repo") return false
  const tags = record["tags"]
  if (Array.isArray(tags) && tags.some((tag) => typeof tag === "string" && tag.toLowerCase() === "global")) return true
  return fallbackGlobal
}

function isLessonRecord(record: unknown): boolean {
  if (typeof record === "string") return record.trim() !== ""
  if (!isRecord(record)) return false
  if (lessonText(record) === undefined) return false
  const tags = record["tags"]
  if (Array.isArray(tags) && tags.some((tag) => typeof tag === "string" && tag.toLowerCase() === "lesson")) return true
  // Duck ports that expose a lessons-specific listing have already filtered
  // to lessons, so records without tags are accepted from listLessons only;
  // the caller passes already-filtered flag via scope fallback. Plain memory
  // list() records need the lesson tag, handled by the caller.
  return false
}

export function createDoriLanesFeature(deps: DoriLanesDeps = {}): MicroFeature {
  const nowOf = (): number => (deps.now ?? Date.now)()
  const gitOf = (): GitRunner => deps.gitRunner ?? defaultGitRunner

  return defineFeature({
    name: "dori-lanes",
    apiVersion: 1,
    provides: ["lane-registry", "brief-store"],
    requires: ["session-runtime", "task-ledger"],
    claims: {
      tools: [...DORI_LANE_TOOLS],
      agents: [...DORI_LANE_AGENTS],
      commands: ["/dori"],
    },
    init(ctx: FeatureContext) {
      const storeDir = join(ctx.paths?.dataDir ?? "", "dori")
      const cwdOf = (argCwd?: string): string => argCwd ?? deps.cwd ?? ctx.paths?.projectDir ?? ctx.location?.directory ?? process.cwd()
      const serviceOf = (key: string): unknown => ctx.services?.get(key)

      // Prompt sourcing: injected overrides win, then the staged
      // assets/prompts/dori files (all five names load through the generic
      // loader; lead/review/lane-footer are consumed here, duty/nudge are
      // exposed on the "dori-prompts" service for dori-watchers), then the
      // inline fallbacks. A missing assets root is tolerant and keeps
      // fallbacks.
      const loadedPrompts = loadPromptDir(
        "dori",
        deps.promptsRoot !== undefined ? { assetsRoot: deps.promptsRoot } : {},
      )
      const leadPrompt = deps.prompts?.lead ?? loadedPrompts["lead"] ?? DORI_LEAD_PROMPT_FALLBACK
      const reviewPrompt = deps.prompts?.review ?? loadedPrompts["review"] ?? DORI_REVIEWER_PROMPT_FALLBACK
      const laneFooterAsset = deps.prompts?.laneFooter ?? loadedPrompts["lane-footer"]
      const laneFooterTemplate = laneFooterAsset !== undefined ? laneFooterAsset.trimEnd() : undefined
      const dutyPrompt = deps.prompts?.duty ?? loadedPrompts["duty"]
      const nudgePrompt = deps.prompts?.nudge ?? loadedPrompts["nudge"]
      const doriPrompts: Record<string, string> = {
        ...loadedPrompts,
        lead: leadPrompt,
        review: reviewPrompt,
        ...(laneFooterAsset !== undefined ? { "lane-footer": laneFooterAsset } : {}),
        ...(dutyPrompt !== undefined ? { duty: dutyPrompt } : {}),
        ...(nudgePrompt !== undefined ? { nudge: nudgePrompt } : {}),
      }

      const registerServices = (): void => {
        if (ctx.services === undefined || typeof ctx.services.set !== "function") return
        ctx.services.set(LANE_REGISTRY_SERVICE_KEY, {
          dataDir: storeDir,
          getLane: (key: string) => getLane(storeDir, key),
          listLanes: () => listLanes(storeDir),
          readReports: (key: string) => readReports(storeDir, key),
          readCheckpoints: (key: string) => readCheckpoints(storeDir, key),
          listInbox: (ref?: string, state?: "queued" | "delivered" | "held") => listInbox(storeDir, ref, state === undefined ? undefined : { state }),
        })
        ctx.services.set(BRIEF_STORE_SERVICE_KEY, {
          dataDir: storeDir,
          readBrief: (key: string) => readBrief(storeDir, key),
          briefPath: (key: string) => briefFilePath(storeDir, key),
        })
        ctx.services.set(DORI_PROMPTS_SERVICE_KEY, {
          dataDir: storeDir,
          prompts: doriPrompts,
          getPrompt: (name: string) => doriPrompts[name],
        })
      }
      registerServices()

      // --- soft probes -------------------------------------------------------

      const callDuck = async (
        port: unknown,
        names: readonly string[],
        arg: unknown,
      ): Promise<{ found: boolean; result?: unknown; error?: string }> => {
        if (port === undefined || port === null) return { found: false }
        if (typeof port === "function") {
          try {
            return { found: true, result: await (port as (input: unknown) => Promise<unknown>)(arg) }
          } catch (err) {
            return { found: true, error: errorText(err) }
          }
        }
        const fn = getFn(port, names)
        if (fn === undefined) return { found: false }
        try {
          return { found: true, result: await fn.call(port, arg) }
        } catch (err) {
          return { found: true, error: errorText(err) }
        }
      }

      type ProbeOutcome = "ok" | "failed" | "absent"
      const probeRuntime = async (sessionID: string): Promise<{ outcome: ProbeOutcome; absent: boolean; error?: string }> => {
        const port = deps.runtimePort ?? serviceOf(SESSION_RUNTIME_SERVICE_KEY)
        const call = await callDuck(port, ["probe", "probeSession"], { sessionID })
        if (!call.found) return { outcome: "absent", absent: true }
        if (call.error !== undefined) return { outcome: "failed", absent: false, error: call.error }
        const raw = call.result
        if (isRecord(raw)) {
          if (raw["ok"] === true) return { outcome: "ok", absent: false }
          if (raw["ok"] === false) return { outcome: "failed", absent: false, error: typeof raw["error"] === "string" ? raw["error"] : "session probe refused" }
          const word = typeof raw["probe"] === "string" ? raw["probe"] : typeof raw["state"] === "string" ? raw["state"] : undefined
          if (word !== undefined) {
            return word === "gone" || word === "error"
              ? { outcome: "failed", absent: false, error: `session probe word ${word}` }
              : { outcome: "ok", absent: false }
          }
          return { outcome: "failed", absent: false, error: "session probe returned no affirmative signal" }
        }
        if (typeof raw === "string") {
          return raw === "gone" || raw === "error"
            ? { outcome: "failed", absent: false, error: `session probe word ${raw}` }
            : { outcome: "ok", absent: false }
        }
        return { outcome: "failed", absent: false, error: "session probe returned an unreadable result" }
      }

      const probeGuard = async (input: {
        key: string
        placement: string
        sessionID?: string
        goal?: string
      }): Promise<{ allowed: boolean; absent: boolean; error?: string }> => {
        const port = deps.guardFn ?? serviceOf(GUARD_SERVICE_KEY)
        const call = await callDuck(port, ["canLaunch", "can_launch", "check", "predicate"], input)
        if (!call.found) return { allowed: true, absent: true }
        if (call.error !== undefined) return { allowed: false, absent: false, error: call.error }
        if (explicitDenial(call.result, ["ok", "allowed", "canLaunch"])) return { allowed: false, absent: false }
        return { allowed: true, absent: false }
      }

      const probeLessons = async (): Promise<{
        global: string[]
        repo: string[]
        absent: boolean
      }> => {
        const port = deps.lessonsPort ?? serviceOf(MEMORY_SERVICE_KEY)
        if (port === undefined || port === null) return { global: [], repo: [], absent: true }
        const global: string[] = []
        const repo: string[] = []
        const push = (record: unknown, fallbackGlobal: boolean, requireTag: boolean): void => {
          const text = lessonText(record)
          if (text === undefined) return
          if (requireTag && !isLessonRecord(record)) return
          if (lessonScope(record, fallbackGlobal)) global.push(text)
          else repo.push(text)
        }
        const lessonsFn = getFn(port, ["listLessons", "lessons"])
        if (lessonsFn !== undefined) {
          try {
            const globalRaw: unknown = await lessonsFn.call(port, "global")
            const repoRaw: unknown = await lessonsFn.call(port, "repo")
            for (const record of Array.isArray(globalRaw) ? globalRaw : []) push(record, true, false)
            for (const record of Array.isArray(repoRaw) ? repoRaw : []) push(record, false, false)
            return { global: global.slice(0, MAX_GLOBAL_LESSONS), repo: repo.slice(0, MAX_REPO_LESSONS), absent: false }
          } catch {
            return { global: [], repo: [], absent: true }
          }
        }
        const listFn = getFn(port, ["list"])
        if (listFn !== undefined) {
          try {
            const raw: unknown = await listFn.call(port, "dori")
            const records = Array.isArray(raw) ? raw : isRecord(raw) && Array.isArray(raw["items"]) ? (raw["items"] as unknown[]) : []
            for (const record of records) push(record, false, true)
            return { global: global.slice(0, MAX_GLOBAL_LESSONS), repo: repo.slice(0, MAX_REPO_LESSONS), absent: false }
          } catch {
            return { global: [], repo: [], absent: true }
          }
        }
        return { global: [], repo: [], absent: true }
      }

      const probeTaskLedger = async (input: {
        key: string
        placement: string
        sessionID?: string
        goal?: string
        briefFirstLine: string
      }): Promise<{ taskID?: string; absent: boolean; error?: string }> => {
        const port = deps.taskLedger ?? serviceOf(TASK_LEDGER_SERVICE_KEY)
        const promptText = input.goal ?? input.briefFirstLine
        const call = await callDuck(port, ["create", "createTask", "register"], {
          title: `dori lane ${input.key}`,
          prompt: `Lane ${input.key} (${input.placement}): ${promptText}`.slice(0, 500),
          ...(input.sessionID !== undefined ? { sessionID: input.sessionID } : {}),
        })
        if (!call.found) return { absent: true }
        if (call.error !== undefined) return { absent: false, error: call.error }
        const raw = call.result
        if (typeof raw === "string" && raw.trim() !== "") return { taskID: raw.trim(), absent: false }
        if (isRecord(raw) && typeof raw["id"] === "string" && raw["id"].trim() !== "") return { taskID: raw["id"].trim(), absent: false }
        return { absent: false, error: "task-ledger create returned no task id" }
      }

      const probeDoneVerifier = async (
        lane: LaneRecord,
      ): Promise<{ verified: boolean; absent: boolean; refused: boolean; error?: string }> => {
        const port = deps.doneVerifier ?? serviceOf(DONE_VERIFIER_SERVICE_KEY)
        const call = await callDuck(port, ["verify", "verifyDone", "check"], { key: lane.key, doneContract: lane.doneContract ?? "", lane })
        if (!call.found) return { verified: false, absent: true, refused: false }
        if (call.error !== undefined) return { verified: false, absent: false, refused: true, error: call.error }
        if (explicitDenial(call.result, ["ok", "verified", "allowed"])) return { verified: false, absent: false, refused: true }
        return { verified: true, absent: false, refused: false }
      }

      // --- brief composition ---------------------------------------------------

      const laneFooter = (key: string): string => {
        if (laneFooterTemplate !== undefined) {
          return laneFooterTemplate.split("<key>").join(key).split("%KEY%").join(key)
        }
        return [
          "---",
          "Lane operating notes (added by dori-lanes):",
          `- Report progress with lane_report { key: "${key}", text: "..." } at milestones and whenever you are blocked or waiting on someone.`,
          `- Record each finished step once with lane_checkpoint { key: "${key}", stepId: "<step>" } so completed work survives a restart.`,
          `- When the work is complete, call lane_ready { key: "${key}", evidence: ["<what proves it>"] } with concrete evidence, answer any review, then call lane_done.`,
        ].join("\n")
      }

      const lessonsSection = (global: string[], repo: string[]): string => {
        if (global.length === 0 && repo.length === 0) return ""
        const lines = ["## Lessons"]
        if (global.length > 0) {
          lines.push("", "Global:")
          for (const text of global) lines.push(`- ${text}`)
        }
        if (repo.length > 0) {
          lines.push("", "Repo:")
          for (const text of repo) lines.push(`- ${text}`)
        }
        return lines.join("\n")
      }

      // --- lane_start ------------------------------------------------------------

      const laneStart = async (args: Record<string, unknown>): Promise<Record<string, unknown>> => {
        let key: string
        try {
          key = validateLaneKey(str(args, "key") ?? args["key"])
        } catch (err) {
          return fromError(err)
        }
        if ((RESERVED_LANE_KEYS as readonly string[]).includes(key)) {
          return usageRefusal(
            `lane key "${key}" is reserved`,
            "reserved_lane_key",
            `Reserved lane keys (${RESERVED_LANE_KEYS.join(", ")}) name harness roles, not worker lanes. Pick a different key.`,
            { key },
          )
        }
        const placement = str(args, "placement")
        if (placement === undefined) {
          return usageRefusal("placement is required", "placement_required", `Pass placement as one of: ${LANE_PLACEMENTS.join(", ")}.`)
        }
        if (!(LANE_PLACEMENTS as readonly string[]).includes(placement)) {
          return usageRefusal(
            `placement "${placement}" is not a canonical placement`,
            "placement_not_canonical",
            `Pass placement as one of: ${LANE_PLACEMENTS.join(", ")}.`,
            { placement, canonicalPlacements: [...LANE_PLACEMENTS] },
          )
        }
        const brief = typeof args["brief"] === "string" ? (args["brief"] as string) : undefined
        if (brief === undefined || brief.trim() === "") {
          return usageRefusal("brief is required and must be non-empty text", "brief_required", "Pass the lane brief markdown text containing a Placement line.")
        }
        const lineMatch = PLACEMENT_LINE_PATTERN.exec(brief)
        if (lineMatch === null) {
          return usageRefusal(
            "brief has no Placement line",
            "placement_line_missing",
            `Add a line "Placement: ${placement}" to the brief so the placement is explicit in the brief text.`,
            { placement },
          )
        }
        const lineValue = lineMatch[1] ?? ""
        if (lineValue !== placement) {
          return usageRefusal(
            `brief Placement line says "${lineValue}" but placement argument is "${placement}"`,
            "placement_mismatch",
            "Make the brief Placement line and the placement argument name the same canonical placement.",
            { placement, briefPlacement: lineValue },
          )
        }
        const sessionID = str(args, "sessionID", "sessionId")
        const goal = str(args, "goal")
        const doneContract = str(args, "doneContract")

        const guard = await probeGuard({ key, placement, ...(sessionID !== undefined ? { sessionID } : {}), ...(goal !== undefined ? { goal } : {}) })
        if (guard.error !== undefined) {
          return refusal({
            error: `host guard probe failed: ${guard.error}`,
            kind: "wrong_state",
            code: "guard_error",
            hint: "Fix the dori-watchers guard service, then retry lane_start.",
            retryable: false,
            key,
          })
        }
        if (!guard.allowed) {
          return refusal({
            error: `host guard (service "${GUARD_SERVICE_KEY}") refused lane "${key}" launch`,
            kind: "wrong_state",
            code: "guard_refused",
            hint: "Wait for host capacity to free up (dori-watchers guard), then retry lane_start.",
            retryable: true,
            key,
          })
        }

        const lessons = await probeLessons()
        const briefFirstLine = brief.split("\n").map((line) => line.trim()).find((line) => line !== "") ?? key
        const task = await probeTaskLedger({ key, placement, ...(sessionID !== undefined ? { sessionID } : {}), ...(goal !== undefined ? { goal } : {}), briefFirstLine })

        let runtimeAbsent = false
        let startupVerdict: string
        if (sessionID === undefined) {
          startupVerdict = "STARTUP_NO_GOAL"
          const port = deps.runtimePort ?? serviceOf(SESSION_RUNTIME_SERVICE_KEY)
          runtimeAbsent = getFn(port, ["probe", "probeSession"]) === undefined && typeof port !== "function"
        } else {
          const probe = await probeRuntime(sessionID)
          runtimeAbsent = probe.absent
          if (probe.outcome === "ok") startupVerdict = "STARTUP_OK"
          else if (probe.outcome === "failed") startupVerdict = "STARTUP_ERROR"
          else startupVerdict = goal !== undefined ? "STARTUP_ERROR" : "STARTUP_NO_GOAL"
        }

        const status = sessionID !== undefined ? "working" : "waiting"
        const briefPath = briefFilePath(storeDir, key)
        let lane: LaneRecord
        try {
          lane = createLane(
            storeDir,
            {
              key,
              placement,
              status,
              startupVerdict,
              briefPath,
              ...(sessionID !== undefined ? { sessionID } : {}),
              ...(task.taskID !== undefined ? { taskID: task.taskID } : {}),
              ...(doneContract !== undefined ? { doneContract } : {}),
            },
            { now: nowOf() },
          )
        } catch (err) {
          return fromError(err)
        }

        const lessonsBlock = lessonsSection(lessons.global, lessons.repo)
        const briefText = [brief.trim(), laneFooter(key), ...(lessonsBlock !== "" ? [lessonsBlock] : [])].join("\n\n") + "\n"
        try {
          writeBrief(storeDir, key, briefText)
        } catch (err) {
          return refusal({
            error: `lane "${key}" was created but its brief could not be written: ${errorText(err)}`,
            kind: "wrong_state",
            code: "brief_write_failed",
            hint: "Check the data directory is writable, then rewrite the brief for this lane.",
            retryable: false,
            key,
            lane,
            laneCreated: true,
          })
        }
        const created = getLane(storeDir, key) ?? lane

        let delivery: Record<string, unknown> = { attempted: false, status: "not-attempted" }
        if (sessionID !== undefined) {
          const notice = `[dori lane start] lane=${key} placement=${placement} status=${status} verdict=${startupVerdict} brief=${briefPath}${goal !== undefined ? ` goal=${goal}` : ""}`
          try {
            const gateResult = await ctx.injector.inject({
              sessionID,
              role: "system",
              text: notice,
              marker: `dori-lane-start:${key}`,
              source: "dori-lanes",
            })
            delivery = { attempted: true, status: gateResult.status, ...(gateResult.error !== undefined ? { error: gateResult.error } : {}) }
          } catch (err) {
            delivery = { attempted: true, status: "failed", error: errorText(err) }
          }
        }

        return {
          ok: true,
          key,
          lane: created,
          briefPath,
          status,
          startupVerdict,
          runtimeAbsent,
          guardAbsent: guard.absent,
          lessonsAbsent: lessons.absent,
          lessonsInjected: lessons.global.length + lessons.repo.length,
          lessonsGlobal: lessons.global.length,
          lessonsRepo: lessons.repo.length,
          taskAbsent: task.absent,
          ...(task.taskID !== undefined ? { taskID: task.taskID } : {}),
          ...(task.error !== undefined ? { taskError: task.error } : {}),
          delivery,
        }
      }

      // --- lane_status -----------------------------------------------------------

      const laneStatus = async (args: Record<string, unknown>): Promise<Record<string, unknown>> => {
        const keyArg = str(args, "key")
        try {
          if (keyArg !== undefined) {
            const key = validateLaneKey(keyArg)
            const lane = getLane(storeDir, key)
            if (lane === undefined) {
              return refusal({
                error: `lane not found: ${key}`,
                kind: "not_found",
                code: "lane_not_found",
                hint: "Create the lane first with lane_start, or check the lane key.",
                retryable: false,
                key,
              })
            }
            return {
              ok: true,
              key,
              lane,
              counts: {
                reports: readReports(storeDir, key).length,
                checkpoints: readCheckpoints(storeDir, key).length,
                inboxQueued: listInbox(storeDir, key, { state: "queued" }).length,
              },
            }
          }
          const { lanes, corruptCount } = listLanes(storeDir)
          const countsByStatus: Record<string, number> = {}
          for (const lane of lanes) countsByStatus[lane.status] = (countsByStatus[lane.status] ?? 0) + 1
          return { ok: true, lanes, countsByStatus, corruptCount, total: lanes.length }
        } catch (err) {
          return fromError(err)
        }
      }

      // --- lane_report -------------------------------------------------------------

      const laneReport = async (args: Record<string, unknown>): Promise<Record<string, unknown>> => {
        const keyArg = str(args, "key")
        const text = str(args, "text", "report")
        if (text === undefined) {
          return usageRefusal("report text is required", "report_text_required", "Pass text as the non-empty report body.")
        }
        const statusRaw = args["status"]
        if (statusRaw !== undefined && statusRaw !== "working" && statusRaw !== "waiting") {
          return usageRefusal(`invalid report status "${String(statusRaw)}"`, "report_status_invalid", "Pass status as working or waiting, or omit it.")
        }
        const evidenceResult = evidenceField(args, false)
        if (!evidenceResult.ok) return evidenceResult.result
        try {
          const key = validateLaneKey(keyArg ?? args["key"])
          const entry = appendReport(
            storeDir,
            key,
            {
              text,
              kind: "report",
              ...(statusRaw !== undefined ? { status: statusRaw as "working" | "waiting" } : {}),
              ...(evidenceResult.evidence !== undefined ? { evidence: evidenceResult.evidence } : {}),
            },
            { now: nowOf() },
          )
          return { ok: true, key, report: entry, lane: getLane(storeDir, key) }
        } catch (err) {
          return fromError(err)
        }
      }

      // --- lane_ready ----------------------------------------------------------------

      const laneReady = async (args: Record<string, unknown>): Promise<Record<string, unknown>> => {
        const evidenceResult = evidenceField(args, true)
        if (!evidenceResult.ok) return evidenceResult.result
        try {
          const key = validateLaneKey(str(args, "key") ?? args["key"])
          const lane = getLane(storeDir, key)
          if (lane === undefined) {
            return refusal({
              error: `lane not found: ${key}`,
              kind: "not_found",
              code: "lane_not_found",
              hint: "Create the lane first with lane_start, or check the lane key.",
              retryable: false,
              key,
            })
          }
          if (lane.status !== "working" && lane.status !== "waiting") {
            return refusal({
              error: `lane "${key}" cannot become ready from status "${lane.status}"`,
              kind: "wrong_state",
              code: "invalid_lane_state",
              hint: "Only a working or waiting lane can be marked ready.",
              retryable: false,
              key,
              status: lane.status,
            })
          }
          appendReport(storeDir, key, { text: "Lane marked ready.", kind: "report", evidence: evidenceResult.evidence }, { now: nowOf() })
          const updated = updateLaneStatus(storeDir, key, "ready", { now: nowOf() })
          return { ok: true, key, lane: updated }
        } catch (err) {
          return fromError(err)
        }
      }

      // --- lane_done -------------------------------------------------------------------

      const laneDone = async (args: Record<string, unknown>): Promise<Record<string, unknown>> => {
        let lane: LaneRecord
        let key: string
        try {
          key = validateLaneKey(str(args, "key") ?? args["key"])
          const found = getLane(storeDir, key)
          if (found === undefined) {
            return refusal({
              error: `lane not found: ${key}`,
              kind: "not_found",
              code: "lane_not_found",
              hint: "Create the lane first with lane_start, or check the lane key.",
              retryable: false,
              key,
            })
          }
          lane = found
        } catch (err) {
          return fromError(err)
        }
        if (lane.status !== "ready") {
          return refusal({
            error: `lane "${key}" cannot be done from status "${lane.status}"`,
            kind: "wrong_state",
            code: "invalid_lane_state",
            hint: "Mark the lane ready with evidence first (lane_ready), then call lane_done.",
            retryable: false,
            key,
            status: lane.status,
          })
        }

        let doneContractVerified = false
        let verifierAbsent = true
        if (lane.doneContract !== undefined && lane.doneContract.trim() !== "") {
          const verdict = await probeDoneVerifier(lane)
          verifierAbsent = verdict.absent
          if (verdict.refused) {
            return refusal({
              error: `done-contract verification refused lane "${key}"${verdict.error !== undefined ? `: ${verdict.error}` : ""}`,
              kind: "wrong_state",
              code: "done_contract_unverified",
              hint: "Satisfy every Done signal in the lane done-contract, then retry lane_done.",
              retryable: false,
              key,
              doneContractVerified: false,
            })
          }
          doneContractVerified = verdict.verified
        }

        const cwd = cwdOf(str(args, "cwd", "worktree"))
        const runner = gitOf()
        let statusResult: GitRunResult
        try {
          statusResult = await runner(["status", "--porcelain"], { cwd })
        } catch (err) {
          return refusal({
            error: `git status check failed for lane "${key}": ${errorText(err)}`,
            kind: "wrong_state",
            code: "git_check_failed",
            hint: "Check that git is available and the worktree path exists, then retry lane_done.",
            retryable: false,
            key,
          })
        }
        if (statusResult.status !== 0) {
          return refusal({
            error: `git status failed (exit ${statusResult.status}) for lane "${key}"${statusResult.stderr?.trim() ? `: ${statusResult.stderr.trim()}` : ""}`,
            kind: "wrong_state",
            code: "git_status_failed",
            hint: "Run git status in the worktree, fix the problem, then retry lane_done.",
            retryable: false,
            key,
          })
        }
        if (statusResult.stdout.trim() !== "") {
          return refusal({
            error: `worktree for lane "${key}" is dirty; uncommitted changes remain`,
            kind: "wrong_state",
            code: "worktree_dirty",
            hint: "Commit or stash the dirty worktree changes, then retry lane_done.",
            retryable: false,
            key,
            git: { dirty: true, unpushed: null },
          })
        }

        let countResult: GitRunResult
        try {
          countResult = await runner(["rev-list", "--count", "@{upstream}..HEAD"], { cwd })
        } catch (err) {
          return refusal({
            error: `git unpushed check failed for lane "${key}": ${errorText(err)}`,
            kind: "wrong_state",
            code: "git_check_failed",
            hint: "Check that git is available and the worktree path exists, then retry lane_done.",
            retryable: false,
            key,
          })
        }
        if (countResult.status !== 0) {
          return refusal({
            error: `cannot prove lane "${key}" is pushed: no usable upstream for HEAD${countResult.stderr?.trim() ? ` (${countResult.stderr.trim()})` : ""}`,
            kind: "wrong_state",
            code: "upstream_unavailable",
            hint: "Push the branch with an upstream (git push -u origin HEAD), then retry lane_done.",
            retryable: false,
            key,
            git: { dirty: false, unpushed: null },
          })
        }
        const unpushed = Number.parseInt(countResult.stdout.trim(), 10)
        if (!Number.isFinite(unpushed) || unpushed < 0) {
          return refusal({
            error: `cannot parse unpushed commit count for lane "${key}": "${countResult.stdout.trim()}"`,
            kind: "wrong_state",
            code: "git_unparsed",
            hint: "Run git rev-list --count @{upstream}..HEAD in the worktree and check its output.",
            retryable: false,
            key,
          })
        }
        if (unpushed > 0) {
          return refusal({
            error: `lane "${key}" has ${unpushed} unpushed commit(s)`,
            kind: "wrong_state",
            code: "unpushed_commits",
            hint: "Push the commits (git push), then retry lane_done.",
            retryable: false,
            key,
            git: { dirty: false, unpushed },
          })
        }

        try {
          appendReport(storeDir, key, { text: "Lane done claimed.", kind: "report" }, { now: nowOf() })
          const updated = updateLaneStatus(storeDir, key, "done-claimed", { now: nowOf() })
          return {
            ok: true,
            key,
            lane: updated,
            doneContractVerified,
            doneVerifierAbsent: verifierAbsent,
            git: { dirty: false, unpushed: 0, cwd },
          }
        } catch (err) {
          return fromError(err)
        }
      }

      // --- lane_checkpoint --------------------------------------------------------------

      const laneCheckpoint = async (args: Record<string, unknown>): Promise<Record<string, unknown>> => {
        const stepId = str(args, "stepId", "step")
        if (stepId === undefined) {
          return usageRefusal("stepId is required", "step_id_required", "Pass stepId as the non-empty id of the completed step.")
        }
        const evidenceResult = evidenceField(args, false)
        if (!evidenceResult.ok) return evidenceResult.result
        try {
          const key = validateLaneKey(str(args, "key") ?? args["key"])
          const result = appendCheckpoint(
            storeDir,
            key,
            {
              stepId,
              ...(str(args, "result") !== undefined ? { result: str(args, "result") } : {}),
              ...(evidenceResult.evidence !== undefined ? { evidence: evidenceResult.evidence } : {}),
              ...(str(args, "remoteEffect") !== undefined ? { remoteEffect: str(args, "remoteEffect") } : {}),
            },
            { now: nowOf() },
          )
          return {
            ok: true,
            key,
            appended: result.appended,
            record: result.record,
            ...(result.existing !== undefined ? { existing: result.existing } : {}),
          }
        } catch (err) {
          return fromError(err)
        }
      }

      const tools: Record<string, V1ToolDefinition> = {
        lane_start: {
          description:
            "Start a dori lane: validates the lane key, refuses reserved keys (lead, duty), enforces the placement gate (canonical placement plus a matching Placement line in the brief), probes the host guard when registered, injects capped memory lessons into the brief footer, registers a backing task when task-ledger is present, writes the brief, creates the lane record (working with a sessionID, waiting without), stamps a startup verdict, and delivers a start notice through the prompt gate when a sessionID is given. Absent soft services are labelled in the result, never faked.",
          args: {
            type: "object",
            properties: {
              key: { type: "string" },
              placement: { type: "string", enum: [...LANE_PLACEMENTS] },
              brief: { type: "string" },
              sessionID: { type: "string" },
              goal: { type: "string" },
              doneContract: { type: "string" },
            },
            required: ["key", "placement", "brief"],
          },
          execute: async (args) => laneStart(args),
        },
        lane_status: {
          description:
            "Read lane state. With a key: the lane record plus report, checkpoint, and queued-inbox counts. Without a key: all lanes with counts by status and the corrupt-record count.",
          args: { type: "object", properties: { key: { type: "string" } } },
          execute: async (args) => laneStatus(args),
        },
        lane_report: {
          description:
            "Append a progress report to the lane journal (kind report). Resets the lane nudge counters and stamps lastReportAt. An optional status of working or waiting flips the lane status.",
          args: {
            type: "object",
            properties: {
              key: { type: "string" },
              text: { type: "string" },
              status: { type: "string", enum: ["working", "waiting"] },
              evidence: { type: "array", items: { type: "string" } },
            },
            required: ["key", "text"],
          },
          execute: async (args) => laneReport(args),
        },
        lane_ready: {
          description:
            "Mark a working or waiting lane ready. Evidence is required: a non-empty array of concrete proof strings. Appends a ready report to the journal, then sets status ready.",
          args: {
            type: "object",
            properties: {
              key: { type: "string" },
              evidence: { type: "array", items: { type: "string" } },
            },
            required: ["key", "evidence"],
          },
          execute: async (args) => laneReady(args),
        },
        lane_done: {
          description:
            "Claim a ready lane done. Refuses from any non-ready status, refuses when the lane done-contract verifier (dori-gate) refuses, refuses a dirty worktree (git status --porcelain) and refuses unpushed commits (git rev-list --count upstream..HEAD). On success the lane becomes done-claimed.",
          args: {
            type: "object",
            properties: { key: { type: "string" }, cwd: { type: "string" } },
            required: ["key"],
          },
          execute: async (args) => laneDone(args),
        },
        lane_checkpoint: {
          description:
            "Record a completed step once per stepId (first close wins). A repeat stepId returns the existing record with appended:false instead of overwriting.",
          args: {
            type: "object",
            properties: {
              key: { type: "string" },
              stepId: { type: "string" },
              result: { type: "string" },
              evidence: { type: "array", items: { type: "string" } },
              remoteEffect: { type: "string" },
            },
            required: ["key", "stepId"],
          },
          execute: async (args) => laneCheckpoint(args),
        },
      }

      return {
        tools,
        agents: {
          "dori-lead": {
            description: DORI_LEAD_PROMPT_FALLBACK,
            prompt: leadPrompt,
            mode: "all",
          },
          "dori-reviewer": {
            description: DORI_REVIEWER_PROMPT_FALLBACK,
            prompt: reviewPrompt,
            mode: "subagent",
          },
        },
        commands: {
          "/dori": {
            template:
              "Dori lane board: use lane_status for the board, lane_start to open a lane (brief needs a Placement line), lane_report/lane_checkpoint for progress, lane_ready with evidence, then lane_done once the tree is clean and pushed.",
          },
        },
      }
    },
  })
}

export const doriLanes = createDoriLanesFeature()
