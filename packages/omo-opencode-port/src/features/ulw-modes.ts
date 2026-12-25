import { defineFeature, type FeatureContext, type MicroFeature } from "../kernel/micro-feature.ts"
import {
  createUlwLoopService,
  sanitizeUlwLoopSession,
  ULW_LOOP_SERVICE_KEY,
  ulwLoopCheckpointPath,
  ulwLoopStorageKey,
  type UlwLoopService,
  type UlwLoopState,
} from "./ulw-loop.ts"

// ulw-execute / ulw-research: real entry points onto shared stores, not
// registration-only stubs.
// - ulw_execute starts the ulw-loop checkpoint store (the "ulw-loop" service
//   when registered, otherwise the same shared helpers from ulw-loop.ts), so
//   ulw_loop status/checkpoint/complete operate on the loop it started.
// - ulw_research creates one orchestration task per lane through the
//   "task-ledger" service when present; when it is absent it returns
//   explicitly labelled plan-only lane specs and creates nothing.

export const TASK_LEDGER_SERVICE_KEY = "task-ledger"

export interface TaskLedgerCreateInput { title: string; prompt: string; sessionID?: string }
export interface TaskLedgerLike {
  create(input: TaskLedgerCreateInput): unknown
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v)
}
function str(v: unknown): string | undefined {
  return typeof v === "string" && v.length > 0 ? v : undefined
}
function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

function asUlwLoopService(v: unknown): UlwLoopService | undefined {
  if (!isRecord(v)) return undefined
  const start = v["start"]
  if (typeof start !== "function") return undefined
  return v as unknown as UlwLoopService
}

function asTaskLedger(v: unknown): TaskLedgerLike | undefined {
  if (!isRecord(v)) return undefined
  const create = v["create"]
  if (typeof create === "function") {
    const fn = create as (input: TaskLedgerCreateInput) => unknown
    return { create: (input) => fn.call(v, input) }
  }
  const createTask = v["createTask"]
  if (typeof createTask === "function") {
    const fn = createTask as (input: TaskLedgerCreateInput) => unknown
    return { create: (input) => fn.call(v, input) }
  }
  return undefined
}

function summarizeCreatedTask(out: unknown, spec: { title: string; prompt: string }): Record<string, unknown> {
  if (typeof out === "string" && out.length > 0) {
    return { id: out, title: spec.title, status: "queued", prompt: spec.prompt }
  }
  if (isRecord(out)) {
    return {
      ...(str(out["id"]) ? { id: str(out["id"]) } : {}),
      title: str(out["title"]) ?? spec.title,
      status: str(out["status"]) ?? "queued",
      prompt: str(out["prompt"]) ?? spec.prompt,
      ...(str(out["sessionID"]) ? { sessionID: str(out["sessionID"]) } : {}),
    }
  }
  return { title: spec.title, status: "queued", prompt: spec.prompt }
}

export function createUlwExecuteFeature(): MicroFeature {
  return defineFeature({
    name: "ulw-execute",
    apiVersion: 1,
    requires: ["ulw-loop"],
    claims: { commands: ["/ulw-execute"], agents: ["ulw-executor"] },
    init(ctx: FeatureContext) {
      const fallbackSvc = createUlwLoopService(ctx)
      const resolveProjectDir = (projectDir?: string): string =>
        projectDir ?? ctx.paths?.projectDir ?? (ctx.location?.directory ? ctx.location.directory : process.cwd())
      return {
        agents: {
          "ulw-executor": {
            description: "Ultrawork execution agent (planner.md prompt family). ulw_execute starts the ulw_loop checkpoint store; lanes then run via workflow/task tools and record checkpoints there.",
            mode: "all",
          },
        },
        commands: {
          "/ulw-execute": {
            template: "Start the ultrawork loop with the ulw_execute tool (starts the same checkpoint store as ulw_loop action=start), then run workflow/task lanes and record checkpoints via ulw_loop. Boulder state in .omo/boulder.json.",
          },
        },
        tools: {
          ulw_execute: {
            description: "Start ultrawork execution for real: creates the ulw-loop checkpoint (<projectDir>/.omo/ulw-loop/<sessionID>/checkpoint.json, mirrored to storage key ulw-loop:<sessionID>) with status in_progress via the shared ulw-loop service/helpers, and returns the started state. Lane work then continues via workflow/task tools recording checkpoints on this loop.",
            args: {
              objective: { type: "string" },
              sessionID: { type: "string" },
              projectDir: { type: "string" },
            },
            async execute(args: Record<string, unknown>, toolCtx?: { sessionID?: string }) {
              const sessionRaw = str(args["sessionID"]) ?? str(args["sessionId"]) ?? toolCtx?.sessionID ?? "default"
              const sessionID = sanitizeUlwLoopSession(sessionRaw)
              const objective = str(args["objective"]) ?? str(args["goal"])
              if (!objective) return { error: "objective is required", sessionID }
              const projectDirArg = str(args["projectDir"])
              const registered = asUlwLoopService(ctx.services?.get(ULW_LOOP_SERVICE_KEY))
              const svc: UlwLoopService = registered ?? fallbackSvc
              let state: UlwLoopState
              try {
                state = await svc.start({ objective, sessionID, ...(projectDirArg ? { projectDir: projectDirArg } : {}) })
              } catch (e) {
                return { error: errMsg(e), sessionID }
              }
              const checkpointPath =
                typeof svc.checkpointPath === "function"
                  ? svc.checkpointPath({ sessionID, ...(projectDirArg ? { projectDir: projectDirArg } : {}) })
                  : ulwLoopCheckpointPath(resolveProjectDir(projectDirArg), sessionID)
              const storageKey =
                typeof svc.storageKey === "function" ? svc.storageKey(sessionID) : ulwLoopStorageKey(sessionID)
              return {
                ...state,
                sessionID,
                started: true,
                startedBy: "ulw_execute",
                via: registered ? `service:${ULW_LOOP_SERVICE_KEY}` : "shared-checkpoint-helpers",
                checkpointPath,
                storageKey,
              }
            },
          },
        },
      }
    },
  })
}

export function createUlwResearchFeature(): MicroFeature {
  return defineFeature({
    name: "ulw-research",
    apiVersion: 1,
    requires: ["teams"],
    claims: { commands: ["/ulw-research"], agents: ["ulw-researcher"] },
    init(ctx: FeatureContext) {
      return {
        agents: {
          "ulw-researcher": {
            description: "Parallel research agent. ulw_research creates one task-ledger task per research lane when the task-ledger service is present; otherwise it returns labelled plan-only lane specs.",
            mode: "subagent",
          },
        },
        commands: {
          "/ulw-research": {
            template: "Run the ulw_research tool: it creates parallel research tasks in the task ledger (one per lane) when task-ledger is present, then synthesize from task_output. See ulw-research skill body.",
          },
        },
        tools: {
          ulw_research: {
            description: "Research fan-out: creates one orchestration task per lane via the task-ledger service when present and returns the created tasks. When task-ledger is absent, returns explicitly labelled plan-only lane specs (mode:'plan-only', planOnly:true) and creates nothing.",
            args: { question: { type: "string" }, lanes: { type: "number" }, sessionID: { type: "string" } },
            async execute(args: Record<string, unknown>, toolCtx?: { sessionID?: string }) {
              const question = String(args["question"] ?? "")
              const lanes = Math.min(Math.max(Number(args["lanes"] ?? 3) || 3, 1), 8)
              const laneSpecs = Array.from({ length: lanes }, (_, i) => ({
                title: `research-lane-${i + 1}`,
                prompt: `Investigate lane ${i + 1} of: ${question}. Return evidence with file paths.`,
              }))
              const sessionID = str(args["sessionID"]) ?? str(args["sessionId"]) ?? toolCtx?.sessionID
              const ledger = asTaskLedger(ctx.services?.get(TASK_LEDGER_SERVICE_KEY))
              if (!ledger) {
                return {
                  question,
                  mode: "plan-only",
                  planOnly: true,
                  created: false,
                  tasks: [] as Array<Record<string, unknown>>,
                  lanes: laneSpecs,
                  reason:
                    "task-ledger service is not present (services map has no 'task-ledger'), so no research tasks were created. This is a plan-only result: create the lane tasks yourself via task_create if a ledger is available.",
                }
              }
              const tasks: Array<Record<string, unknown>> = []
              const errors: Array<{ title: string; error: string }> = []
              for (const spec of laneSpecs) {
                try {
                  const out: unknown = await ledger.create({
                    title: spec.title,
                    prompt: spec.prompt,
                    ...(sessionID ? { sessionID } : {}),
                  })
                  tasks.push(summarizeCreatedTask(out, spec))
                } catch (e) {
                  errors.push({ title: spec.title, error: errMsg(e) })
                }
              }
              const mode = errors.length === 0 ? "created" : tasks.length > 0 ? "created-with-errors" : "failed"
              return {
                question,
                mode,
                planOnly: false,
                created: tasks.length > 0,
                tasks,
                lanes: laneSpecs,
                ...(errors.length > 0 ? { errors } : {}),
                ...(errors.length > 0 && tasks.length === 0
                  ? { error: `task-ledger create failed for all lanes: ${errors[0]?.error ?? "unknown error"}` }
                  : {}),
              }
            },
          },
        },
      }
    },
  })
}
