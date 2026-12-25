// Hermes-parity reimplementation (Nous Research Hermes Agent, MIT).
// Source behavior: `hermes-agent` tools/delegate_task_tool.py
// (DELEGATE_TASK_SCHEMA; G01-G05 contracts reused from the W4
// hermes-dispatch surface: buildDelegateTaskSchema, normalizeDelegateTaskArgs,
// delegateTaskArgsError, planDelegateDelivery, delegateRoleToolSurface,
// validateDelegateOutput, HermesDelegationBackends),
// tools/code_execution_tool.py (EXECUTE_CODE_SCHEMA via
// build_execute_code_schema; self_checked_args=['code']; a command arg or
// non-string code redirects to terminal), tools/cronjob_tools.py
// (CRONJOB_SCHEMA; jobless create/list split from job actions).
// W5 rows H040-H108 (T23, T24, T30). SHELLS: delegate_task and
// cronjob_manage dispatch to injected W7 service deps; execute_code
// dispatches to the injected W9 kernel dep. This file NEVER spawns.
// Refusals name the exact missing dep.
//
// Service deps (factory field -> ctx.services key -> refusal code):
//   delegationService -> "hermes-delegation-service" -> hermes_delegate_task_service_missing
//   codeKernel        -> "hermes-execute-code-service" -> hermes_execute_code_service_missing
//   cronService       -> "hermes-cron-service"       -> hermes_cronjob_manage_service_missing
// A service dep is a function (args) => Promise<unknown> or an object with a
// matching method (delegate/execute/manage/run/call).

import type { V1ToolDefinition } from "../kernel/host-types.ts"
import { defineFeature, type FeatureContext, type MicroFeature } from "../kernel/micro-feature.ts"
import {
  buildDelegateTaskSchema,
  delegateRoleToolSurface,
  delegateTaskArgsError,
  normalizeDelegateTaskArgs,
  planDelegateDelivery,
  validateDelegateOutput,
  type HermesDispatchHandler,
} from "./hermes-dispatch.ts"

export const HERMES_DELEGATION_TOOL_NAMES = ["delegate_task", "execute_code", "cronjob_manage"] as const

export interface HermesToolSchemaDef {
  name: string
  description: string
  parameters: Record<string, unknown>
}

export const HERMES_EXECUTE_CODE_SCHEMA: HermesToolSchemaDef = {
  name: "execute_code",
  description: "Run Python that calls Hermes tools programmatically via RPC, collapsing 3+ call chains into one turn; only stdout returns. Wrong-tool guard: a command arg or non-string code refuses naming terminal. The sandbox tool set is the session-enabled subset of the allowed list, generated per session by the kernel (W9).",
  parameters: {
    type: "object",
    properties: {
      code: { type: "string" },
      reset: { type: "boolean" },
    },
    required: ["code"],
  },
}

/** self_checked_args for execute_code (handler owns required-checks, per registry semantics). */
export const HERMES_EXECUTE_CODE_SELF_CHECKED_ARGS = ["code"] as const

export const HERMES_CRONJOB_MANAGE_SCHEMA: HermesToolSchemaDef = {
  name: "cronjob_manage",
  description: "Create/list/update/pause/resume/remove/trigger scheduled agent jobs. Action dispatch splits jobless actions (create, list) from job actions (remove, update, run/run_now/trigger, pause, resume). Engine and delivery semantics are W7.",
  parameters: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["create", "list", "update", "pause", "resume", "remove", "run", "run_now", "trigger"] },
      job_id: { type: "string" },
      prompt: { type: "string" },
      schedule: { type: "string" },
      name: { type: "string" },
      repeat: { type: "integer" },
      deliver: { type: "string" },
      failure_deliver: { type: "string" },
      skills: { type: "array", items: { type: "string" } },
      catch_up: { type: "boolean" },
      wrap_response: { type: "boolean" },
      script: { type: "string" },
      monitor: { type: "boolean" },
      no_agent: { type: "boolean" },
      context_from: { type: "array", items: { type: "string" } },
      continuity: { type: "boolean" },
      enabled_toolsets: { type: "array", items: { type: "string" } },
      workdir: { type: "string" },
      timezone: { type: "string" },
      jitter_seconds: { type: "integer" },
      attach_to_session: { type: "boolean" },
      paused: { type: "boolean" },
      paused_reason: { type: "string" },
      pinned: { type: "boolean" },
    },
    required: ["action"],
  },
}

export function hermesDelegateTaskSchemaDef(config: { maxConcurrentChildren: number; spawnDepth: number; independentCompletions?: boolean }): HermesToolSchemaDef {
  const built = buildDelegateTaskSchema(config)
  const parameters = built["parameters"] as Record<string, unknown>
  return {
    name: "delegate_task",
    description: "Spawn isolated subagents (single or batch of self-contained goals) and control running children (list/steer/stop/continue). Top-level delegations always run in the background (a background arg is deprecated and ignored); depth>0 children run synchronously. A leaf role has no delegate_task. output_schema misses keep raw text with schema_valid=false, never discard the child result.",
    parameters,
  }
}

export const HERMES_DELEGATION_SCHEMAS: Record<string, HermesToolSchemaDef> = {
  delegate_task: hermesDelegateTaskSchemaDef({ maxConcurrentChildren: 3, spawnDepth: 0 }),
  execute_code: HERMES_EXECUTE_CODE_SCHEMA,
  cronjob_manage: HERMES_CRONJOB_MANAGE_SCHEMA,
}

export type HermesDelegationService =
  | ((args: Record<string, unknown>) => Promise<unknown>)
  | Record<string, unknown>

export interface HermesDelegationDeps {
  delegationService?: HermesDelegationService
  codeKernel?: HermesDelegationService
  cronService?: HermesDelegationService
  maxConcurrentChildren?: number
  spawnDepth?: number
  independentCompletions?: boolean
  /** W4 backend registry seam (G05); when present, routing is checked before dispatch. */
  backends?: { route: (configured: string, task: Record<string, unknown>) => { ok: boolean; error?: string; backend?: string } }
  configuredBackend?: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function servicesFrom(callCtx: Record<string, unknown>): Map<string, unknown> | undefined {
  const candidate = callCtx["services"]
  return candidate instanceof Map ? candidate : undefined
}

function refusal(code: string, tool: string, depKey: string): Record<string, unknown> {
  return {
    ok: false,
    code,
    error: `${code}: tool '${tool}' requires the injected dep '${depKey}'; none was provided, so the call is refused instead of inventing output`,
    tool,
    missingDep: depKey,
  }
}

async function invokeService(
  service: unknown,
  args: Record<string, unknown>,
  methods: readonly string[],
): Promise<unknown> {
  if (typeof service === "function") {
    return await (service as (a: Record<string, unknown>) => Promise<unknown>)(args)
  }
  if (isRecord(service)) {
    for (const method of methods) {
      const fn = service[method]
      if (typeof fn === "function") {
        return await (fn as (a: Record<string, unknown>) => Promise<unknown>).call(service, args)
      }
    }
  }
  throw new Error("service dep is present but not callable (no function or known method)")
}

export function createHermesDelegationHandlers(deps: HermesDelegationDeps = {}): Record<string, HermesDispatchHandler> {
  const maxBatch = Math.max(1, deps.maxConcurrentChildren ?? 3)
  const depth = deps.spawnDepth ?? 0

  const delegateTask: HermesDispatchHandler = async (args, callCtx) => {
    const normalized = normalizeDelegateTaskArgs(args)
    const argError = delegateTaskArgsError(normalized, maxBatch)
    if (argError !== undefined) {
      return { ok: false, code: "hermes_delegate_task_args_refused", error: argError, tool: "delegate_task" }
    }
    const role = callCtx["role"]
    if (role === "leaf" || role === "orchestrator") {
      const surface = delegateRoleToolSurface({
        role: role as "leaf" | "orchestrator",
        depth: typeof callCtx["depth"] === "number" ? (callCtx["depth"] as number) : depth,
        orchestratorEnabled: callCtx["orchestratorEnabled"] === true,
      })
      if (!surface.allowed("delegate_task")) {
        return {
          ok: false,
          code: "hermes_delegate_role_denied",
          error: `hermes_delegate_role_denied: ${surface.error ?? "this role may not call delegate_task"}`,
          tool: "delegate_task",
          deniedTools: surface.deniedTools,
        }
      }
    }
    if (deps.backends !== undefined) {
      for (const task of normalized.tasks) {
        const routed = deps.backends.route(deps.configuredBackend ?? "default", task)
        if (!routed.ok) {
          return { ok: false, code: "delegation_backend_unavailable", error: routed.error ?? "delegation backend unusable; task refused", tool: "delegate_task" }
        }
      }
    }
    const services = servicesFrom(callCtx)
    const dep = deps.delegationService ?? services?.get("hermes-delegation-service")
    if (dep === undefined) return refusal("hermes_delegate_task_service_missing", "delegate_task", "hermes-delegation-service")
    const delivery = planDelegateDelivery({
      depth: typeof callCtx["depth"] === "number" ? (callCtx["depth"] as number) : depth,
      independentCompletions: deps.independentCompletions === true,
      tasks: normalized.tasks,
    })
    const result = await invokeService(
      dep,
      {
        tasks: normalized.tasks,
        action: normalized.action,
        ...(normalized.subagentId !== undefined ? { subagent_id: normalized.subagentId } : {}),
        ...(normalized.message !== undefined ? { message: normalized.message } : {}),
        ignored: normalized.ignored,
        delivery,
        sessionID: callCtx["sessionID"],
      },
      ["delegate", "spawn", "execute"],
    )
    return result
  }

  const executeCode: HermesDispatchHandler = async (args, callCtx) => {
    if ("command" in args) {
      return {
        ok: false,
        code: "execute_code_wrong_tool_terminal",
        error: "execute_code_wrong_tool_terminal: a 'command' argument belongs to the terminal tool, not execute_code; use terminal for shell commands and execute_code for tool-RPC Python",
        tool: "execute_code",
      }
    }
    if (typeof args["code"] !== "string" || args["code"] === "") {
      return {
        ok: false,
        code: "execute_code_wrong_tool_terminal",
        error: "execute_code_wrong_tool_terminal: execute_code requires string code; for shell commands use the terminal tool",
        tool: "execute_code",
      }
    }
    const services = servicesFrom(callCtx)
    const dep = deps.codeKernel ?? services?.get("hermes-execute-code-service")
    if (dep === undefined) return refusal("hermes_execute_code_service_missing", "execute_code", "hermes-execute-code-service")
    return invokeService(dep, { code: args["code"], reset: args["reset"] === true, sessionID: callCtx["sessionID"] }, ["execute", "run"])
  }

  const cronjobManage: HermesDispatchHandler = async (args, callCtx) => {
    const services = servicesFrom(callCtx)
    const dep = deps.cronService ?? services?.get("hermes-cron-service")
    if (dep === undefined) return refusal("hermes_cronjob_manage_service_missing", "cronjob_manage", "hermes-cron-service")
    return invokeService(dep, { ...args, sessionID: callCtx["sessionID"] }, ["manage", "execute", "run"])
  }

  return { delegate_task: delegateTask, execute_code: executeCode, cronjob_manage: cronjobManage }
}

export { validateDelegateOutput }

export function parseHermesToolsDelegationConfig(input: unknown): Record<string, unknown> {
  if (input !== null && typeof input === "object" && !Array.isArray(input)) {
    return input as Record<string, unknown>
  }
  return {}
}

export function createHermesToolsDelegationFeature(deps: HermesDelegationDeps = {}): MicroFeature<Record<string, unknown>> {
  const schemas: Record<string, HermesToolSchemaDef> = {
    delegate_task: hermesDelegateTaskSchemaDef({
      maxConcurrentChildren: deps.maxConcurrentChildren ?? 3,
      spawnDepth: deps.spawnDepth ?? 0,
      ...(deps.independentCompletions !== undefined ? { independentCompletions: deps.independentCompletions } : {}),
    }),
    execute_code: HERMES_EXECUTE_CODE_SCHEMA,
    cronjob_manage: HERMES_CRONJOB_MANAGE_SCHEMA,
  }
  return defineFeature<Record<string, unknown>>({
    name: "hermes-tools-delegation",
    apiVersion: 1,
    provides: ["hermes-tools-delegation"],
    configSchema: { parse: parseHermesToolsDelegationConfig },
    claims: { tools: [...HERMES_DELEGATION_TOOL_NAMES] },
    init(ctx: FeatureContext<Record<string, unknown>>) {
      const handlers = createHermesDelegationHandlers(deps)
      const tools: Record<string, V1ToolDefinition> = {}
      for (const name of HERMES_DELEGATION_TOOL_NAMES) {
        const schema = schemas[name]!
        const handler = handlers[name]!
        tools[name] = {
          description: schema.description,
          args: schema.parameters,
          execute: async (args: Record<string, unknown>, toolCtx: { sessionID: string }) =>
            handler(args, { sessionID: toolCtx.sessionID, tool: name, services: ctx.services }),
        }
      }
      ctx.services.set("hermes-tools-delegation", { handlers, schemas })
      return { tools }
    },
  })
}
