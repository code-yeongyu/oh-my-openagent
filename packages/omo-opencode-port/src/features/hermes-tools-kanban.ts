// Hermes-parity reimplementation (Nous Research Hermes Agent, MIT).
// Source behavior: `hermes-agent` tools/kanban_tools.py + tools/kanban_tools_schemas.py
// (15 loop-generated registrations, T31-T45; every schema adds optional
// board and task_id; kanban_list/kanban_unblock are orchestrator-only;
// lifecycle tools refuse unbound workers; kanban_complete requires
// summary|result with kernel-verified created_cards/artifacts;
// kanban_block routes by kind; kanban_schedule parks a task as scheduled
// until a deadline or orchestrator unblock, with a SCHEDULED_UNTIL=<ISO8601>
// marker form and unreadable until refused, never parked).
// EXPOSURE ANOMALY (preserved): kanban_schedule is registered (toolset
// kanban) but absent from _HERMES_CORE_TOOLS / TOOLSETS["kanban"], so it is
// registered=true with inCoreToolset=false in the central registry.
// W5 rows H040-H108 (T31-T45). SHELLS: handlers dispatch to the injected
// W7 kanban service dep; kanban_schedule validates its deadline in-shell
// before dispatch. Refusals name the exact dep.
//
// Service dep: factory field kanbanService -> ctx.services
// "hermes-kanban-service" -> hermes_kanban_service_missing. The dep is a
// function (tool, args) => Promise<unknown> or an object with one method
// per tool name plus a generic execute(tool, args).

import type { V1ToolDefinition } from "../kernel/host-types.ts"
import { defineFeature, type FeatureContext, type MicroFeature } from "../kernel/micro-feature.ts"
import type { HermesDispatchHandler } from "./hermes-dispatch.ts"

export const HERMES_KANBAN_TOOL_NAMES = [
  "kanban_show",
  "kanban_list",
  "kanban_complete",
  "kanban_block",
  "kanban_schedule",
  "kanban_request_review",
  "kanban_request_changes",
  "kanban_heartbeat",
  "kanban_comment",
  "kanban_attach",
  "kanban_attach_url",
  "kanban_attachments",
  "kanban_create",
  "kanban_unblock",
  "kanban_link",
] as const

export interface HermesToolSchemaDef {
  name: string
  description: string
  parameters: Record<string, unknown>
}

const boardProp = { type: "string", description: "Optional board override (resolution: env board -> current-board symlink -> default)" }
const taskIdProp = { type: "string", description: "Optional task id; dispatcher workers default to their bound task" }

function kanbanSchema(name: string, description: string, properties: Record<string, unknown>, required: string[] = []): HermesToolSchemaDef {
  return {
    name,
    description,
    parameters: { type: "object", properties: { ...properties, board: boardProp }, required },
  }
}

export const HERMES_KANBAN_SCHEMAS: Record<string, HermesToolSchemaDef> = {
  kanban_show: kanbanSchema("kanban_show", "Read full task state including parent handoffs, attempts, comments, and formatted worker_context. A bare call outside a dispatcher worker returns a pointer to kanban_list, not state.", { task_id: taskIdProp }),
  kanban_list: kanbanSchema("kanban_list", "List task summaries for orchestrator routing (recomputes ready tasks first). Orchestrator-only: task workers never see it. Bounded with truncation metadata (default 50, max 200).", {
    assignee: { type: "string" },
    status: { type: "string" },
    tenant: { type: "string" },
    include_archived: { type: "boolean" },
    limit: { type: "integer" },
  }),
  kanban_complete: kanbanSchema("kanban_complete", "Mark task done with structured handoff. At least one of summary/result is required (handler-enforced). created_cards ids are kernel-verified (phantom ids block completion); declared artifact paths must exist.", {
    task_id: taskIdProp,
    summary: { type: "string" },
    metadata: { type: "object" },
    result: { type: "string" },
    created_cards: { type: "array", items: { type: "string" } },
    artifacts: { type: "array", items: { type: "string" } },
  }),
  kanban_block: kanbanSchema("kanban_block", "Stop work, routed by block kind: dependency parks to todo and auto-resumes when parents finish (degrades to needs_input with no open parent); repeated same-reason blocks escalate to triage.", {
    task_id: taskIdProp,
    reason: { type: "string" },
    kind: { type: "string", enum: ["dependency", "needs_input", "capability", "transient"] },
  }, ["reason"]),
  kanban_schedule: kanbanSchema("kanban_schedule", "Park task as scheduled until a deadline or orchestrator unblock. Ends the run; task is non-dispatchable while scheduled. A SCHEDULED_UNTIL=<ISO8601> marker in reason works like until; an unreadable marker/until is refused, not parked. Registered but not in the core toolset (exposure anomaly).", {
    task_id: taskIdProp,
    reason: { type: "string" },
    until: { type: "string", description: "ISO8601 deadline, or a SCHEDULED_UNTIL=<ISO8601> marker inside reason" },
  }),
  kanban_request_review: kanbanSchema("kanban_request_review", "Hand a self-verified task to a reviewer before done: moves the task to the review column (not a block) and notifies subscribers.", {
    task_id: taskIdProp,
    summary: { type: "string" },
    reviewer: { type: "string" },
    metadata: { type: "object" },
    artifacts: { type: "array", items: { type: "string" } },
  }, ["summary"]),
  kanban_request_changes: kanbanSchema("kanban_request_changes", "Reviewer verdict: send task back with required changes. Closes the review run, reapplies parent dependency gating, requeues without closing as done.", {
    task_id: taskIdProp,
    reason: { type: "string" },
  }, ["reason"]),
  kanban_heartbeat: kanbanSchema("kanban_heartbeat", "Liveness signal during long operations. Pure side effect, no state transition; not run-ownership gated.", {
    task_id: taskIdProp,
    note: { type: "string" },
  }),
  kanban_comment: kanbanSchema("kanban_comment", "Append a durable comment to the task thread. Unknown-arg rejection happens before field validation.", {
    task_id: { type: "string" },
    body: { type: "string" },
  }, ["task_id", "body"]),
  kanban_attach: kanbanSchema("kanban_attach", "Attach a file to a task from inline base64 bytes. For genuine artifacts only (next worker/human downloads); scratch/intermediate files excluded.", {
    task_id: taskIdProp,
    filename: { type: "string" },
    content_type: { type: "string" },
    content_base64: { type: "string" },
  }, ["filename", "content_base64"]),
  kanban_attach_url: kanbanSchema("kanban_attach_url", "Attach a file by URL (server-side download at the engine). http/https only, 25 MB cap enforced by the engine. Legacy title alias for filename is honoured unadvertised.", {
    task_id: taskIdProp,
    url: { type: "string" },
    filename: { type: "string" },
    content_type: { type: "string" },
  }, ["url"]),
  kanban_attachments: kanbanSchema("kanban_attachments", "List a task's attached files with on-disk paths (id/filename/content_type/size/uploader).", { task_id: taskIdProp }),
  kanban_create: kanbanSchema("kanban_create", "Create a task, optionally as child of the current one. Delegated children are rejected from mutating board state (engine-enforced). Unadvertised compat args session_id (provenance) and project_id (alias of project) are accepted by the engine.", {
    title: { type: "string" },
    assignee: { type: "string" },
    body: { type: "string" },
    parents: { type: "array", items: { type: "string" } },
    tenant: { type: "string" },
    priority: { type: "integer" },
    workspace_kind: { type: "string" },
    workspace_path: { type: "string" },
    project: { type: "string" },
    triage: { type: "boolean" },
    idempotency_key: { type: "string" },
    max_runtime_seconds: { type: "integer" },
    initial_status: { type: "string" },
    skills: { type: "array", items: { type: "string" } },
    goal_mode: { type: "boolean" },
    completion_contract: { type: "object" },
    goal_max_turns: { type: "integer" },
    model: { type: "string" },
    provider: { type: "string" },
  }, ["title", "assignee"]),
  kanban_unblock: kanbanSchema("kanban_unblock", "Move a blocked task to ready (parents done) or todo (parents open). Orchestrator-only; worker ownership enforced by the engine.", { task_id: { type: "string" } }, ["task_id"]),
  kanban_link: kanbanSchema("kanban_link", "Add a parent->child dependency edge after creation. Cycles/self-links/running children are rejected by the engine; a worker linking its own running card proves ownership with expected_child_run_id.", {
    parent_id: { type: "string" },
    child_id: { type: "string" },
    expected_child_run_id: { type: "string" },
  }, ["parent_id", "child_id"]),
}

export type HermesKanbanService =
  | ((tool: string, args: Record<string, unknown>) => Promise<unknown>)
  | Record<string, unknown>

export interface HermesKanbanDeps {
  kanbanService?: HermesKanbanService
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function servicesFrom(callCtx: Record<string, unknown>): Map<string, unknown> | undefined {
  const candidate = callCtx["services"]
  return candidate instanceof Map ? candidate : undefined
}

async function invokeKanban(
  service: unknown,
  tool: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  if (typeof service === "function") {
    return await (service as (t: string, a: Record<string, unknown>) => Promise<unknown>)(tool, args)
  }
  if (isRecord(service)) {
    const named = service[tool]
    if (typeof named === "function") {
      return await (named as (a: Record<string, unknown>) => Promise<unknown>).call(service, args)
    }
    const generic = service["execute"]
    if (typeof generic === "function") {
      return await (generic as (t: string, a: Record<string, unknown>) => Promise<unknown>).call(service, tool, args)
    }
  }
  throw new Error("kanban service dep is present but not callable (no function, named method, or execute)")
}

/**
 * kanban_schedule in-shell validation (parks semantics live at the W7
 * engine; the shell refuses an unreadable deadline instead of parking):
 * `until` must parse as a date when present, and a SCHEDULED_UNTIL= marker
 * in reason must carry a parseable ISO8601 value.
 */
export function kanbanScheduleValidation(args: Record<string, unknown>): { ok: true; until?: string } | { ok: false; error: string } {
  const until = typeof args["until"] === "string" ? (args["until"] as string) : undefined
  if (until !== undefined && until !== "") {
    if (Number.isNaN(Date.parse(until))) {
      return { ok: false, error: `kanban_schedule_invalid_until: until '${until}' is not a parseable date; refused, not parked` }
    }
    return { ok: true, until }
  }
  const reason = typeof args["reason"] === "string" ? (args["reason"] as string) : ""
  const marker = /SCHEDULED_UNTIL=(\S+)/.exec(reason)
  if (marker !== null) {
    const value = marker[1]!
    if (Number.isNaN(Date.parse(value))) {
      return { ok: false, error: `kanban_schedule_invalid_until: SCHEDULED_UNTIL marker '${value}' in reason is not parseable; refused, not parked` }
    }
    return { ok: true, until: value }
  }
  return { ok: true }
}

export function createHermesKanbanHandlers(deps: HermesKanbanDeps = {}): Record<string, HermesDispatchHandler> {
  const handlers: Record<string, HermesDispatchHandler> = {}
  for (const tool of HERMES_KANBAN_TOOL_NAMES) {
    handlers[tool] = async (args, callCtx) => {
      if (tool === "kanban_schedule") {
        const validation = kanbanScheduleValidation(args)
        if (!validation.ok) {
          return { ok: false, code: "kanban_schedule_invalid_until", error: validation.error, tool }
        }
      }
      const services = servicesFrom(callCtx)
      const dep = deps.kanbanService ?? services?.get("hermes-kanban-service")
      if (dep === undefined) {
        return {
          ok: false,
          code: "hermes_kanban_service_missing",
          error: `hermes_kanban_service_missing: tool '${tool}' requires the injected dep 'hermes-kanban-service'; none was provided, so the call is refused instead of inventing output`,
          tool,
          missingDep: "hermes-kanban-service",
        }
      }
      return invokeKanban(dep, tool, { ...args, sessionID: callCtx["sessionID"] })
    }
  }
  return handlers
}

export function parseHermesToolsKanbanConfig(input: unknown): Record<string, unknown> {
  if (input !== null && typeof input === "object" && !Array.isArray(input)) {
    return input as Record<string, unknown>
  }
  return {}
}

export function createHermesToolsKanbanFeature(deps: HermesKanbanDeps = {}): MicroFeature<Record<string, unknown>> {
  return defineFeature<Record<string, unknown>>({
    name: "hermes-tools-kanban",
    apiVersion: 1,
    provides: ["hermes-tools-kanban"],
    configSchema: { parse: parseHermesToolsKanbanConfig },
    claims: { tools: [...HERMES_KANBAN_TOOL_NAMES] },
    init(ctx: FeatureContext<Record<string, unknown>>) {
      const handlers = createHermesKanbanHandlers(deps)
      const tools: Record<string, V1ToolDefinition> = {}
      for (const name of HERMES_KANBAN_TOOL_NAMES) {
        const schema = HERMES_KANBAN_SCHEMAS[name]!
        const handler = handlers[name]!
        tools[name] = {
          description: schema.description,
          args: schema.parameters,
          execute: async (args: Record<string, unknown>, toolCtx: { sessionID: string }) =>
            handler(args, { sessionID: toolCtx.sessionID, tool: name, services: ctx.services }),
        }
      }
      ctx.services.set("hermes-tools-kanban", { handlers, schemas: HERMES_KANBAN_SCHEMAS })
      return { tools }
    },
  })
}
