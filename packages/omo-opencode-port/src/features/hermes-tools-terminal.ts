// Hermes-parity reimplementation (Nous Research Hermes Agent, MIT).
// Source behavior: `hermes-agent` tools/terminal_tool.py (TERMINAL_SCHEMA;
// foreground default timeout 180s, over-long foreground requests become
// tracked background processes with notify, result capped 100,000 chars;
// backends table in terminal_backends/backends.py), tools/process_manage_tool.py
// (PROCESS_SCHEMA actions list|poll|log|wait|kill|write|submit|close|handoff),
// tools/read_terminal_tool.py (read_terminal desktop_ui pane),
// tools/close_terminal_tool.py (close_terminal hides the tab, process keeps
// running; explicitly not a kill).
// W5 rows H040-H108 (T07, T08, T48, T49). SHELLS: handlers dispatch to the
// injected W9 terminal service dep (backend selection via the W4
// selectHermesTerminalBackend table, re-exported below). This file never
// spawns. ARGV-ONLY CONTRACT: the dep receives an argv array and must spawn
// shell:false; a bare string `command` form is refused in-shell with
// hermes_terminal_argv_required (the engine never receives shell text).
//
// Service dep: factory field terminalService -> ctx.services
// "hermes-terminal-service" -> hermes_terminal_service_missing /
// hermes_process_manage_service_missing / hermes_read_terminal_service_missing /
// hermes_close_terminal_service_missing. The dep is a function
// (args) => Promise<unknown> or an object with a matching method.

import type { V1ToolDefinition } from "../kernel/host-types.ts"
import { defineFeature, type FeatureContext, type MicroFeature } from "../kernel/micro-feature.ts"
import {
  selectHermesTerminalBackend,
  type HermesDispatchHandler,
} from "./hermes-dispatch.ts"

export { selectHermesTerminalBackend }

export const HERMES_TERMINAL_TOOL_NAMES = ["terminal", "process_manage", "read_terminal", "close_terminal"] as const

export interface HermesToolSchemaDef {
  name: string
  description: string
  parameters: Record<string, unknown>
}

export const HERMES_TERMINAL_SCHEMAS: Record<string, HermesToolSchemaDef> = {
  terminal: {
    name: "terminal",
    description: "Run a command in the configured backend environment, foreground or tracked-background. ARGV-ONLY: pass argv (array of strings) and never a shell string; a bare command string is refused in-shell. Foreground default timeout 180s; an over-long foreground request becomes a tracked background process with notify at the engine. A code arg is a wrong-tool guard redirecting to execute_code.",
    parameters: {
      type: "object",
      properties: {
        command: { type: "string", description: "Legacy shell-string form; refused in-shell (argv-only contract). Use argv." },
        argv: { type: "array", items: { type: "string" }, description: "Argument vector, spawned shell:false by the engine" },
        background: { type: "boolean" },
        timeout: { type: "number" },
        workdir: { type: "string" },
        pty: { type: "boolean" },
        notify: { description: "true, or a list of completion patterns" },
        heartbeat: { type: "number", description: "Seconds, minimum 60 at the engine" },
        persist_on_release: { type: "boolean" },
      },
      required: [],
    },
  },
  process_manage: {
    name: "process_manage",
    description: "Poll/wait/log/write to/kill/submit/close/handoff a terminal(background=true) process. Completed results remain retrievable by session_id after the owning conversation resumes. handoff (delegated children only) transfers process ownership to the parent.",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["list", "poll", "log", "wait", "kill", "write", "submit", "close", "handoff"] },
        session_id: { type: "string" },
        data: { type: "string" },
        timeout: { type: "number" },
        offset: { type: "integer" },
        acknowledge: { type: "boolean" },
        limit: { type: "integer" },
      },
      required: ["action"],
    },
  },
  read_terminal: {
    name: "read_terminal",
    description: "Read the in-app terminal pane beside the chat. No args = visible screen + total_lines; shape {total_lines, start, end, viewport_rows, cursor_row, text}.",
    parameters: {
      type: "object",
      properties: {
        start_line: { type: "integer" },
        count: { type: "integer" },
      },
      required: [],
    },
  },
  close_terminal: {
    name: "close_terminal",
    description: "Hide a background process's desktop terminal tab. Hiding only: the process keeps running and buffering (explicitly not a kill).",
    parameters: {
      type: "object",
      properties: {
        process_id: { type: "string" },
      },
      required: ["process_id"],
    },
  },
}

export type HermesTerminalService =
  | ((args: Record<string, unknown>) => Promise<unknown>)
  | Record<string, unknown>

export interface HermesTerminalDeps {
  terminalService?: HermesTerminalService
  /** Configured W9 backend name; validated against the W4 backend table in-shell. */
  backend?: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function servicesFrom(callCtx: Record<string, unknown>): Map<string, unknown> | undefined {
  const candidate = callCtx["services"]
  return candidate instanceof Map ? candidate : undefined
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
  throw new Error("terminal service dep is present but not callable (no function or known method)")
}

function refusal(code: string, tool: string, depKey: string, error?: string): Record<string, unknown> {
  return {
    ok: false,
    code,
    error: error ?? `${code}: tool '${tool}' requires the injected dep '${depKey}'; none was provided, so the call is refused instead of inventing output`,
    tool,
    missingDep: depKey,
  }
}

export function createHermesTerminalHandlers(deps: HermesTerminalDeps = {}): Record<string, HermesDispatchHandler> {
  const resolveDep = (callCtx: Record<string, unknown>): unknown =>
    deps.terminalService ?? servicesFrom(callCtx)?.get("hermes-terminal-service")

  const terminal: HermesDispatchHandler = async (args, callCtx) => {
    if ("code" in args) {
      return {
        ok: false,
        code: "terminal_wrong_tool_execute_code",
        error: "terminal_wrong_tool_execute_code: a 'code' argument belongs to execute_code, not terminal; use execute_code for tool-RPC Python and terminal (argv) for commands",
        tool: "terminal",
      }
    }
    const argv = args["argv"]
    if (!Array.isArray(argv) || argv.length === 0 || !argv.every((v): v is string => typeof v === "string")) {
      return refusal(
        "hermes_terminal_argv_required",
        "terminal",
        "hermes-terminal-service",
        "hermes_terminal_argv_required: terminal is argv-only (shell:false at the engine); pass argv as a non-empty string array. A bare string command is refused in-shell and never reaches the engine as shell text.",
      )
    }
    if (deps.backend !== undefined) {
      const selected = selectHermesTerminalBackend(deps.backend, () => true)
      if (!selected.ok) {
        return { ok: false, code: selected.code, error: selected.error, tool: "terminal" }
      }
    }
    const dep = resolveDep(callCtx)
    if (dep === undefined) return refusal("hermes_terminal_service_missing", "terminal", "hermes-terminal-service")
    const { command: _legacyCommand, ...rest } = args
    void _legacyCommand
    return invokeService(dep, { ...rest, argv, sessionID: callCtx["sessionID"] }, ["terminal", "run", "execute"])
  }

  const makeDelegated = (tool: "process_manage" | "read_terminal" | "close_terminal", code: string): HermesDispatchHandler =>
    async (args, callCtx) => {
      const dep = resolveDep(callCtx)
      if (dep === undefined) return refusal(code, tool, "hermes-terminal-service")
      return invokeService(dep, { ...args, sessionID: callCtx["sessionID"] }, [tool, "execute", "run"])
    }

  return {
    terminal,
    process_manage: makeDelegated("process_manage", "hermes_process_manage_service_missing"),
    read_terminal: makeDelegated("read_terminal", "hermes_read_terminal_service_missing"),
    close_terminal: makeDelegated("close_terminal", "hermes_close_terminal_service_missing"),
  }
}

export function parseHermesToolsTerminalConfig(input: unknown): Record<string, unknown> {
  if (input !== null && typeof input === "object" && !Array.isArray(input)) {
    return input as Record<string, unknown>
  }
  return {}
}

export function createHermesToolsTerminalFeature(deps: HermesTerminalDeps = {}): MicroFeature<Record<string, unknown>> {
  return defineFeature<Record<string, unknown>>({
    name: "hermes-tools-terminal",
    apiVersion: 1,
    provides: ["hermes-tools-terminal"],
    configSchema: { parse: parseHermesToolsTerminalConfig },
    claims: { tools: [...HERMES_TERMINAL_TOOL_NAMES] },
    init(ctx: FeatureContext<Record<string, unknown>>) {
      const handlers = createHermesTerminalHandlers(deps)
      const tools: Record<string, V1ToolDefinition> = {}
      for (const name of HERMES_TERMINAL_TOOL_NAMES) {
        const schema = HERMES_TERMINAL_SCHEMAS[name]!
        const handler = handlers[name]!
        tools[name] = {
          description: schema.description,
          args: schema.parameters,
          execute: async (args: Record<string, unknown>, toolCtx: { sessionID: string }) =>
            handler(args, { sessionID: toolCtx.sessionID, tool: name, services: ctx.services }),
        }
      }
      ctx.services.set("hermes-tools-terminal", { handlers, schemas: HERMES_TERMINAL_SCHEMAS })
      return { tools }
    },
  })
}
