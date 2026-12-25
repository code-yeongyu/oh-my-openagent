// Hermes-parity reimplementation (Nous Research Hermes Agent, MIT).
// Source behavior: `hermes-agent` tools/discord_tool.py (discord /
// discord_admin over one action manifest; core trio fetch_messages,
// search_members, create_thread vs 12 admin actions; shared properties
// guild_id/channel_id/user_id/role_id/message_id/query/name/limit/before/
// after/auto_archive_duration; dynamic filtering by bot capabilities),
// plugins/platforms/a2a/tools.py (_TOOLS table: a2a_discover, a2a_call,
// a2a_list, a2a_history, a2a_orchestrate max 6 parallel peers; fail-closed
// availability gate), tools/message_agent_tool.py
// (message_agent_tool_schema(); INJECTED ONLY into a bot's canonical Bot
// Chat session, never registered; dispatch re-checks the gate so a forged
// call returns a structured error; target validated against the live
// roster; attribution prefixed server-side; returns a queued+delivery_id
// ack, never the reply; FAN_OUT_MAX=8).
// W5 rows H040-H108 (T46, T47, T64-T69). SHELLS for discord/a2a over
// injected W8 platform deps. message_agent is an injected-only surface
// (schema fn + gate fn + handler) and is NEVER in any tools map.
//
// Service deps (factory field -> ctx.services key -> refusal code):
//   discordService -> "hermes-discord-service" -> hermes_discord_service_missing / hermes_discord_admin_service_missing
//   a2aService     -> "hermes-a2a-service"     -> hermes_a2a_service_missing
//   roster         -> "hermes-message-agent-roster"   -> hermes_message_agent_roster_missing
//   messageDispatch-> "hermes-message-agent-dispatch"-> hermes_message_agent_dispatch_missing

import type { V1ToolDefinition } from "../kernel/host-types.ts"
import { defineFeature, type FeatureContext, type MicroFeature } from "../kernel/micro-feature.ts"
import type { HermesDispatchHandler } from "./hermes-dispatch.ts"

export const HERMES_A2A_TOOL_NAMES = [
  "discord",
  "discord_admin",
  "a2a_discover",
  "a2a_call",
  "a2a_list",
  "a2a_history",
  "a2a_orchestrate",
] as const

export const HERMES_MESSAGE_AGENT_FAN_OUT_MAX = 8

export interface HermesToolSchemaDef {
  name: string
  description: string
  parameters: Record<string, unknown>
}

const discordSharedProps: Record<string, unknown> = {
  guild_id: { type: "string" },
  channel_id: { type: "string" },
  user_id: { type: "string" },
  role_id: { type: "string" },
  message_id: { type: "string" },
  query: { type: "string" },
  name: { type: "string" },
  limit: { type: "integer", minimum: 1, maximum: 100, description: "default 50" },
  before: { type: "string" },
  after: { type: "string" },
  auto_archive_duration: { type: "string", enum: ["60", "1440", "4320", "10080"] },
}

export const HERMES_A2A_SCHEMAS: Record<string, HermesToolSchemaDef> = {
  discord: {
    name: "discord",
    description: "Read and participate on Discord: fetch messages, search members, create threads (core trio; the engine filters by detected bot capabilities). Handler errors are structured tool_errors; 403s are enriched with the missing permission.",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["fetch_messages", "search_members", "create_thread"] },
        ...discordSharedProps,
      },
      required: ["action"],
    },
  },
  discord_admin: {
    name: "discord_admin",
    description: "Discord server management: guilds/channels/roles/pins/role assignment/member lookup (12 actions beyond the core trio). Role hierarchy is enforced by Discord; search_members needs the GUILD_MEMBERS intent.",
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: [
            "list_guilds",
            "list_channels",
            "create_channel",
            "delete_channel",
            "list_roles",
            "create_role",
            "delete_role",
            "pin_message",
            "unpin_message",
            "assign_role",
            "remove_role",
            "member_info",
          ],
        },
        ...discordSharedProps,
      },
      required: ["action"],
    },
  },
  a2a_discover: {
    name: "a2a_discover",
    description: "Fetch a remote agent's A2A Agent Card (name/capabilities/skills). Tries v1.0 agent-card.json, falls back v0.2 agent.json on 404 only; cross-origin card interfaces are rejected and the base URL used with a warning at the engine. Malformed URLs are refused.",
    parameters: {
      type: "object",
      properties: { url: { type: "string" } },
      required: ["url"],
    },
  },
  a2a_call: {
    name: "a2a_call",
    description: "Send a task to a peer A2A agent, return its reply. agent is a configured peer name or URL; context_id from a prior reply continues the exchange.",
    parameters: {
      type: "object",
      properties: {
        agent: { type: "string" },
        message: { type: "string" },
        context_id: { type: "string" },
      },
      required: ["agent", "message"],
    },
  },
  a2a_list: {
    name: "a2a_list",
    description: "List configured peers, persisted conversations, and metrics. Served only when the operator opted into A2A (fail-closed gate at the engine).",
    parameters: { type: "object", properties: {}, required: [] },
  },
  a2a_history: {
    name: "a2a_history",
    description: "Recall a persisted A2A conversation transcript by context_id (default 50, max 200 messages). Transcripts survive restarts and compaction (persisted server-side per peer conversation).",
    parameters: {
      type: "object",
      properties: {
        context_id: { type: "string" },
        limit: { type: "integer" },
      },
      required: ["context_id"],
    },
  },
  a2a_orchestrate: {
    name: "a2a_orchestrate",
    description: "Fan a task out to capability-matched peers (max 6 parallel peers at the engine). mode first = first success, best = longest successful reply, all (default) = every reply.",
    parameters: {
      type: "object",
      properties: {
        capability: { type: "string" },
        message: { type: "string" },
        mode: { type: "string", enum: ["all", "first", "best"] },
        context_id: { type: "string" },
      },
      required: ["capability", "message"],
    },
  },
}

export type HermesA2aService =
  | ((args: Record<string, unknown>) => Promise<unknown>)
  | Record<string, unknown>

/** Roster dep: validates target ids against the live Bot Mode roster. */
export interface HermesMessageAgentRoster {
  validate(targets: readonly string[]): Promise<readonly string[]> | readonly string[]
  /** Invalid target ids that failed validation; empty when all are valid. */
  invalid(targets: readonly string[]): Promise<readonly string[]> | readonly string[]
}

export type HermesMessageAgentRosterDep =
  | HermesMessageAgentRoster
  | ((targets: readonly string[]) => Promise<readonly string[]> | readonly string[])

/** Dispatch dep (teams/dori-messenger substrate shape): ack-only, never the reply. */
export interface HermesMessageAgentDispatch {
  dispatch(input: {
    targets: readonly string[]
    message: string
    attribution: string
  }): Promise<{ queued: boolean; delivery_id: string }>
}

export interface HermesA2aDeps {
  discordService?: HermesA2aService
  a2aService?: HermesA2aService
  roster?: HermesMessageAgentRosterDep
  messageDispatch?: HermesMessageAgentDispatch | ((input: { targets: readonly string[]; message: string; attribution: string }) => Promise<{ queued: boolean; delivery_id: string }>)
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
  throw new Error("service dep is present but not callable (no function or known method)")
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

// ---------------------------------------------------------------------------
// message_agent: injected-only surface (never in a tools map)
// ---------------------------------------------------------------------------

export function hermesMessageAgentSchema(): { name: string; description: string; parameters: Record<string, unknown> } {
  return {
    name: "message_agent",
    description: "Bot Mode agent-to-agent DM: message a teammate profile/peer gateway/connected machine, fire-and-forget. Injected only into a bot's canonical Bot Chat session; a forged call returns a structured error. Returns a dispatch ack (queued + delivery_id), never the reply; the reply arrives via background completion notification. Fan-out is bounded to 8 targets.",
    parameters: {
      type: "object",
      properties: {
        target: {
          description: "One target id, or a list of target ids (fan-out, max 8)",
          anyOf: [{ type: "string" }, { type: "array", items: { type: "string" }, maxItems: HERMES_MESSAGE_AGENT_FAN_OUT_MAX }],
        },
        message: { type: "string" },
      },
      required: ["target", "message"],
    },
  }
}

export interface HermesBotChatContextLike {
  botChat?: unknown
  canonicalBotChat?: unknown
  isBotChatSession?: unknown
  sessionKind?: unknown
  origin?: unknown
}

/**
 * Bot Chat gate: true only on explicit canonical Bot Chat session proof.
 * Any ambiguous or missing proof is false (fail-closed), matching the
 * source containment contract.
 */
export function isHermesBotChatSession(ctxLike: HermesBotChatContextLike | Record<string, unknown> | undefined | null): boolean {
  if (!isRecord(ctxLike)) return false
  if (ctxLike["canonicalBotChat"] === true) return true
  if (ctxLike["botChat"] === true) return true
  if (ctxLike["isBotChatSession"] === true) return true
  if (ctxLike["sessionKind"] === "bot-chat" || ctxLike["sessionKind"] === "bot_chat") return true
  if (ctxLike["origin"] === "bot-chat") return true
  return false
}

async function resolveRosterInvalid(
  roster: HermesMessageAgentRosterDep,
  targets: readonly string[],
): Promise<readonly string[]> {
  if (typeof roster === "function") {
    const listed = await roster(targets)
    const valid = new Set(listed)
    return targets.filter((t) => !valid.has(t))
  }
  if (typeof roster.invalid === "function") return roster.invalid(targets)
  const valid = await roster.validate(targets)
  const validSet = new Set(valid)
  return targets.filter((t) => !validSet.has(t))
}

/**
 * message_agent handler (injected-only): forged non-Bot-Chat calls get a
 * structured refusal; fan-out over 8 refuses; targets validate against the
 * roster dep; dispatch is ack-only via the injected dispatch dep.
 */
export function createHermesMessageAgentHandler(deps: HermesA2aDeps = {}): HermesDispatchHandler {
  return async (args, callCtx) => {
    if (!isHermesBotChatSession(callCtx)) {
      return {
        ok: false,
        code: "message_agent_forbidden_non_bot_chat",
        error: "message_agent_forbidden_non_bot_chat: message_agent is injected only into a bot's canonical Bot Chat session; this call has no Bot Chat proof and was refused (forged-call containment)",
        tool: "message_agent",
      }
    }
    const message = typeof args["message"] === "string" ? (args["message"] as string) : ""
    if (message === "") {
      return { ok: false, code: "missing_argument", error: "message_agent requires a non-empty message", tool: "message_agent" }
    }
    const rawTarget = args["target"]
    const targets: string[] = []
    if (typeof rawTarget === "string" && rawTarget !== "") targets.push(rawTarget)
    else if (Array.isArray(rawTarget)) {
      for (const t of rawTarget) if (typeof t === "string" && t !== "") targets.push(t)
    }
    if (targets.length === 0) {
      return { ok: false, code: "missing_argument", error: "message_agent requires at least one target", tool: "message_agent" }
    }
    if (targets.length > HERMES_MESSAGE_AGENT_FAN_OUT_MAX) {
      return {
        ok: false,
        code: "message_agent_fan_out_bound_exceeded",
        error: `message_agent_fan_out_bound_exceeded: fan-out of ${targets.length} targets exceeds FAN_OUT_MAX=${HERMES_MESSAGE_AGENT_FAN_OUT_MAX}; refused`,
        tool: "message_agent",
        fanOutMax: HERMES_MESSAGE_AGENT_FAN_OUT_MAX,
        targetCount: targets.length,
      }
    }
    const services = servicesFrom(callCtx)
    const rosterDep = (deps.roster ?? services?.get("hermes-message-agent-roster")) as HermesMessageAgentRosterDep | undefined
    if (rosterDep === undefined) return refusal("hermes_message_agent_roster_missing", "message_agent", "hermes-message-agent-roster")
    const invalid = await resolveRosterInvalid(rosterDep, targets)
    if (invalid.length > 0) {
      return {
        ok: false,
        code: "message_agent_target_not_in_roster",
        error: `message_agent_target_not_in_roster: target(s) ${invalid.join(", ")} failed roster validation; refused`,
        tool: "message_agent",
        invalidTargets: [...invalid],
      }
    }
    const dispatchDep = deps.messageDispatch ?? services?.get("hermes-message-agent-dispatch")
    if (dispatchDep === undefined) return refusal("hermes_message_agent_dispatch_missing", "message_agent", "hermes-message-agent-dispatch")
    const attribution = typeof callCtx["sessionID"] === "string" ? `bot-chat:${callCtx["sessionID"] as string}` : "bot-chat"
    const ack =
      typeof dispatchDep === "function"
        ? await (dispatchDep as (i: { targets: readonly string[]; message: string; attribution: string }) => Promise<{ queued: boolean; delivery_id: string }>)({ targets, message, attribution })
        : await (dispatchDep as HermesMessageAgentDispatch).dispatch({ targets, message, attribution })
    return { queued: ack.queued === true, delivery_id: ack.delivery_id, targets, tool: "message_agent" }
  }
}

/** Convenience: a directly-callable message_agent surface for injection hosts. */
export async function handleHermesMessageAgent(
  args: Record<string, unknown>,
  ctxLike: Record<string, unknown>,
  deps: HermesA2aDeps = {},
): Promise<unknown> {
  const handler = createHermesMessageAgentHandler(deps)
  return handler(args, ctxLike)
}

export function createHermesA2aHandlers(deps: HermesA2aDeps = {}): Record<string, HermesDispatchHandler> {
  const discord = (tool: "discord" | "discord_admin", code: string): HermesDispatchHandler =>
    async (args, callCtx) => {
      const services = servicesFrom(callCtx)
      const dep = deps.discordService ?? services?.get("hermes-discord-service")
      if (dep === undefined) return refusal(code, tool, "hermes-discord-service")
      return invokeService(dep, { ...args, sessionID: callCtx["sessionID"] }, [tool, "execute", "run"])
    }

  const a2a = (tool: string): HermesDispatchHandler =>
    async (args, callCtx) => {
      const services = servicesFrom(callCtx)
      const dep = deps.a2aService ?? services?.get("hermes-a2a-service")
      if (dep === undefined) return refusal("hermes_a2a_service_missing", tool, "hermes-a2a-service")
      return invokeService(dep, { ...args, sessionID: callCtx["sessionID"] }, [tool, "execute", "run"])
    }

  return {
    discord: discord("discord", "hermes_discord_service_missing"),
    discord_admin: discord("discord_admin", "hermes_discord_admin_service_missing"),
    a2a_discover: a2a("a2a_discover"),
    a2a_call: a2a("a2a_call"),
    a2a_list: a2a("a2a_list"),
    a2a_history: a2a("a2a_history"),
    a2a_orchestrate: a2a("a2a_orchestrate"),
  }
}

export function parseHermesToolsA2aConfig(input: unknown): Record<string, unknown> {
  if (input !== null && typeof input === "object" && !Array.isArray(input)) {
    return input as Record<string, unknown>
  }
  return {}
}

export function createHermesToolsA2aFeature(deps: HermesA2aDeps = {}): MicroFeature<Record<string, unknown>> {
  return defineFeature<Record<string, unknown>>({
    name: "hermes-tools-a2a",
    apiVersion: 1,
    provides: ["hermes-tools-a2a"],
    configSchema: { parse: parseHermesToolsA2aConfig },
    // NOTE: message_agent is deliberately absent: it is injected-only and
    // never claimed or registered as a tool (see createHermesMessageAgentHandler).
    claims: { tools: [...HERMES_A2A_TOOL_NAMES] },
    init(ctx: FeatureContext<Record<string, unknown>>) {
      const handlers = createHermesA2aHandlers(deps)
      const tools: Record<string, V1ToolDefinition> = {}
      for (const name of HERMES_A2A_TOOL_NAMES) {
        const schema = HERMES_A2A_SCHEMAS[name]!
        const handler = handlers[name]!
        tools[name] = {
          description: schema.description,
          args: schema.parameters,
          execute: async (args: Record<string, unknown>, toolCtx: { sessionID: string }) =>
            handler(args, { sessionID: toolCtx.sessionID, tool: name, services: ctx.services }),
        }
      }
      ctx.services.set("hermes-tools-a2a", {
        handlers,
        schemas: HERMES_A2A_SCHEMAS,
        messageAgent: {
          schema: hermesMessageAgentSchema(),
          isBotChatSession: isHermesBotChatSession,
          handler: createHermesMessageAgentHandler(deps),
        },
      })
      return { tools }
    },
  })
}
