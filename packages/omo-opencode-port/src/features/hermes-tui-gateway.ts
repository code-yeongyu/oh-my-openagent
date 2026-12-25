// Hermes-parity reimplementation (Nous Research Hermes Agent, MIT).
// tui_gateway RPC contract (S6-G01..G06, W10): a pure method-table
// dispatcher over injected deps. The method names below are enumerated
// mechanically from hermes-agent `tui_gateway/contracts/*.py`
// (`method("...")` / `canonical_method("...")` declarations, 26
// contract modules); the blueprint denominator is 307 names.
//
// One deliberate exclusion: `client.hello`. Upstream
// `contracts/canonical_hello.py` states a connection with no session
// authority answers -32601 for it, and this loopback gateway carries
// no session authority, so it stays out of the table and answers
// method_not_found exactly like any out-of-contract name. Mechanical
// enumeration of the pinned tree yields 308 distinct names with it;
// the served contract here is the blueprint's 307.
//
// Envelope: { id, method, params } -> { id, result } or
// { id, error: { code, message } }. Unknown method ->
// code "method_not_found" (never widened). Known method with no dep
// -> code "service_not_configured" naming the method. Dispatch order:
// explicit deps.handlers[name], then intrinsic handlers (ping,
// gateway.capabilities, client.capabilities, commands.catalog), then
// a namespace service from deps.services: keys tried are the method
// namespace ("session") and "hermes-<namespace>", and the member
// tried is the full method name then the name after the first dot.
// No timers, no network, no spawn: transports live in
// src/daemon/hermes-tui-rpc.ts and the lead wires them.

import { defineFeature, type FeatureContext, type MicroFeature } from "../kernel/micro-feature.ts"

export type HermesTuiRpcHandler = (params: Record<string, unknown>) => Promise<unknown> | unknown

export interface HermesTuiGatewayDeps {
  handlers?: Readonly<Record<string, HermesTuiRpcHandler>>
  services?: Readonly<Record<string, unknown>>
  agentName?: string
  agentVersion?: string
}

export interface HermesTuiRpcErrorBody {
  code: string
  message: string
}

export type HermesTuiRpcResponse =
  | { id: string | number | null; result: unknown }
  | { id: string | number | null; error: HermesTuiRpcErrorBody }

export class HermesTuiRpcRefusal extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.code = code
  }
}

export const HERMES_TUI_RPC_METHODS: readonly string[] = [
  "a2a.forward",
  "agents.list",
  "approval.pending",
  "approval.received",
  "approval.respond",
  "approval.save_rule",
  "billing.auto_reload",
  "billing.charge",
  "billing.charge_status",
  "billing.keep_going_on_credits",
  "billing.state",
  "billing.step_up",
  "bot_delivery.list",
  "bot_relay.deliver",
  "bot_relay.outbox.drain",
  "bot_relay.reply",
  "bot_relay.roster.sync",
  "browser.manage",
  "clarify.lock",
  "clarify.respond",
  "cli.exec",
  "client.activity",
  "client.capabilities",
  "clipboard.paste",
  "command.dispatch",
  "command.observe",
  "command.resolve",
  "commands.catalog",
  "complete.path",
  "complete.slash",
  "config.get",
  "config.set",
  "config.show",
  "connection.respond",
  "connectors.accounts",
  "connectors.accounts.remove",
  "connectors.accounts.rename",
  "connectors.catalog",
  "connectors.connect",
  "connectors.list",
  "connectors.operation.status",
  "connectors.operation.wake",
  "connectors.policy.get",
  "connectors.policy.set",
  "connectors.tools",
  "cron.cancel",
  "cron.manage",
  "cron.recover",
  "cron.status",
  "cron.submit",
  "delegation.pause",
  "delegation.status",
  "diagnostics.share_nous",
  "display.install",
  "display.lease.acquire",
  "display.lease.release",
  "display.observe",
  "display.start",
  "display.status",
  "display.stop",
  "display.switchSandboxImage",
  "display.thumbnail",
  "file.attach",
  "free_tier.ack_notice",
  "free_tier.challenge_result",
  "free_tier.claim_nudge",
  "free_tier.provision",
  "free_tier.status",
  "gateway.capabilities",
  "groups.approve",
  "groups.attachment.download",
  "groups.attachment.upload",
  "groups.capabilities",
  "groups.context",
  "groups.continue",
  "groups.create",
  "groups.demote",
  "groups.disband",
  "groups.discard",
  "groups.list",
  "groups.list_all",
  "groups.log",
  "groups.members.update",
  "groups.peer.invite",
  "groups.peer.register",
  "groups.peer.revoke",
  "groups.promote",
  "groups.rename",
  "groups.replica_state",
  "groups.replicate",
  "groups.retry",
  "groups.send",
  "groups.state",
  "groups.stop",
  "handoff.fail",
  "handoff.request",
  "handoff.state",
  "i18n.catalog",
  "i18n.languages",
  "image.attach",
  "image.attach_bytes",
  "image.detach",
  "image.generate",
  "image.render",
  "inbox.list",
  "inbox.read",
  "input.detect_drop",
  "insights.get",
  "kanban.run",
  "learning.delete",
  "learning.detail",
  "learning.edit",
  "learning.frames",
  "llm.oneshot",
  "machine.facts",
  "mcp.catalog",
  "mcp.servers.add",
  "mcp.servers.list",
  "mcp.servers.oauth.callback",
  "mcp.servers.oauth.cancel",
  "mcp.servers.oauth.poll",
  "mcp.servers.oauth.start",
  "mcp.servers.remove",
  "mcp.servers.set_api_key",
  "mcp.servers.status",
  "mcp.servers.test",
  "media.attach",
  "media.attach_bytes",
  "message.react",
  "model.disconnect",
  "model.options",
  "model.save_key",
  "onboarding.set_run",
  "onboarding.skip",
  "onboarding.start",
  "onboarding.state",
  "paste.collapse",
  "pdf.attach",
  "pet.cancel",
  "pet.cells",
  "pet.disable",
  "pet.export",
  "pet.gallery",
  "pet.generate",
  "pet.generate.status",
  "pet.hatch",
  "pet.info",
  "pet.info.meta",
  "pet.remove",
  "pet.rename",
  "pet.scale",
  "pet.select",
  "pet.thumb",
  "ping",
  "plugins.catalog.lookup",
  "plugins.list",
  "plugins.manage",
  "preview.restart",
  "process.kill",
  "process.list",
  "process.stop",
  "profiles.configure",
  "profiles.create",
  "profiles.describe",
  "profiles.get_asset",
  "profiles.list",
  "profiles.set_asset",
  "project.facts",
  "projects.add_folder",
  "projects.archive",
  "projects.create",
  "projects.delete",
  "projects.discover_repos",
  "projects.for_cwd",
  "projects.get",
  "projects.list",
  "projects.project_sessions",
  "projects.record_repos",
  "projects.remove_folder",
  "projects.set_active",
  "projects.set_agents",
  "projects.set_primary",
  "projects.tree",
  "projects.update",
  "prompt.background",
  "prompt.btw",
  "prompt.cancel",
  "prompt.history.add",
  "prompt.history.list",
  "prompt.receipt",
  "prompt.recheck_detached_hold",
  "prompt.replace_queued",
  "prompt.resolve_unknown",
  "prompt.resume_queue",
  "prompt.steer_queued",
  "prompt.submit",
  "reload.env",
  "reload.mcp",
  "request.answer",
  "rollback.diff",
  "rollback.list",
  "rollback.restore",
  "rollback.session_diff",
  "runtime.describe",
  "session.account_usage",
  "session.activate",
  "session.active_list",
  "session.archive",
  "session.automation",
  "session.branch",
  "session.branch_stored",
  "session.branch_whole",
  "session.close",
  "session.compress",
  "session.context_breakdown",
  "session.control",
  "session.control.read",
  "session.create",
  "session.cwd.set",
  "session.delete",
  "session.detach",
  "session.events.since",
  "session.events.stats",
  "session.export",
  "session.foreign.import",
  "session.foreign.list",
  "session.foreign.preview",
  "session.history",
  "session.info",
  "session.interrupt",
  "session.list",
  "session.most_recent",
  "session.mutate",
  "session.prune",
  "session.redirect",
  "session.resume",
  "session.save",
  "session.set_hidden",
  "session.stats",
  "session.status",
  "session.steer",
  "session.title",
  "session.transcript",
  "session.undo",
  "session.usage",
  "session.workspace.move",
  "session.worktrees",
  "setup.runtime_check",
  "setup.status",
  "shared_metrics.desktop_connections",
  "shared_metrics.desktop_daily",
  "shared_metrics.desktop_dislike",
  "shared_metrics.desktop_feature_use",
  "shared_metrics.desktop_friction",
  "shared_metrics.desktop_long_frames",
  "shared_metrics.desktop_onboarding",
  "shared_metrics.set",
  "shared_metrics.slash_command",
  "shared_metrics.startup_latency",
  "shared_metrics.status",
  "shared_metrics.update_run",
  "shell.exec",
  "skills.manage",
  "skills.reload",
  "slash.exec",
  "spawn_tree.list",
  "spawn_tree.load",
  "spawn_tree.save",
  "subagent.interrupt",
  "subagent.list",
  "subagent.roster",
  "subagent.steer",
  "subagent.tail",
  "subscription.change",
  "subscription.preview",
  "subscription.resume",
  "subscription.state",
  "subscription.upgrade",
  "system.battery",
  "terminal.resize",
  "tools.configure",
  "tools.list",
  "tools.show",
  "toolsets.list",
  "usage.bars",
  "vault.add",
  "vault.list",
  "vault.lock",
  "vault.preview.fill",
  "vault.remove",
  "vault.source.set",
  "vault.sources",
  "vault.unlock",
  "vault.update",
  "verification.status",
  "voice.record",
  "voice.toggle",
  "voice.tts",
  "wake.feed",
  "wake.pause",
  "wake.resume",
  "wake.start",
  "wake.status",
  "wake.stop",
  "worker.adopt",
  "worker.persist",
  "worker.register",
]

export const HERMES_TUI_RPC_METHOD_SET: ReadonlySet<string> = new Set(HERMES_TUI_RPC_METHODS)

export function isHermesTuiRpcMethod(name: unknown): boolean {
  return typeof name === "string" && HERMES_TUI_RPC_METHOD_SET.has(name)
}

export function hermesTuiRpcMethodNotFound(method: string): HermesTuiRpcErrorBody {
  return { code: "method_not_found", message: `unknown method: ${method}` }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function serviceHandlerFor(method: string, services: Readonly<Record<string, unknown>> | undefined): HermesTuiRpcHandler | undefined {
  if (services === undefined) return undefined
  const dot = method.indexOf(".")
  const namespace = dot > 0 ? method.slice(0, dot) : method
  const short = dot > 0 ? method.slice(dot + 1) : method
  for (const key of [namespace, `hermes-${namespace}`]) {
    const service = services[key]
    if (service === undefined || service === null) continue
    if (typeof service === "function") return service as HermesTuiRpcHandler
    if (!isRecord(service) && typeof service !== "object") continue
    const record = service as Record<string, unknown>
    const member = record[method] ?? record[short]
    if (typeof member === "function") return member.bind(service) as HermesTuiRpcHandler
    const handle = record["handle"]
    if (typeof handle === "function") return (memberBound(handle, service, method)) as HermesTuiRpcHandler
  }
  return undefined
}

function memberBound(fn: unknown, service: unknown, method: string): HermesTuiRpcHandler {
  const bound = fn as (input: { method: string; params: Record<string, unknown> }) => Promise<unknown> | unknown
  return (params) => bound.call(service, { method, params })
}

function intrinsicHandlers(deps: HermesTuiGatewayDeps): Record<string, HermesTuiRpcHandler> {
  const namespaces = [...new Set(HERMES_TUI_RPC_METHODS.map((m) => m.split(".")[0] ?? m))].sort()
  return {
    ping: () => ({ pong: true }),
    "gateway.capabilities": () => ({
      agent: deps.agentName ?? "omo-opencode-port",
      version: deps.agentVersion ?? "0.1.0",
      methodCount: HERMES_TUI_RPC_METHODS.length,
      namespaces,
      methods: [...HERMES_TUI_RPC_METHODS],
    }),
    "client.capabilities": (params) => ({ accepted: true, capabilities: params["client"] ?? params }),
    "commands.catalog": () => ({ commands: [...HERMES_TUI_RPC_METHODS] }),
  }
}

/**
 * Builds the full 307-entry method table. Every contract name gets a
 * handler: explicit dep wins, then intrinsic, then namespace service,
 * then an exact-name refusal handler (thrown HermesTuiRpcRefusal with
 * code service_not_configured, rendered as an error envelope).
 */
export function buildHermesTuiGatewayMethods(deps: HermesTuiGatewayDeps = {}): Map<string, HermesTuiRpcHandler> {
  const intrinsic = intrinsicHandlers(deps)
  const methods = new Map<string, HermesTuiRpcHandler>()
  for (const name of HERMES_TUI_RPC_METHODS) {
    const explicit = deps.handlers?.[name]
    if (explicit !== undefined) {
      methods.set(name, explicit)
      continue
    }
    const own = intrinsic[name]
    if (own !== undefined) {
      methods.set(name, own)
      continue
    }
    const serviced = serviceHandlerFor(name, deps.services)
    if (serviced !== undefined) {
      methods.set(name, serviced)
      continue
    }
    methods.set(name, () => {
      throw new HermesTuiRpcRefusal(
        "service_not_configured",
        `hermes tui-gateway: method '${name}' has no configured service dep (handlers/services); refused by name`,
      )
    })
  }
  return methods
}

function envelopeId(value: unknown): string | number | null {
  if (typeof value === "string" || typeof value === "number") return value
  return null
}

/**
 * Handles one { id, method, params } envelope against a method table.
 * Malformed envelopes and unknown methods never throw: they return
 * error envelopes (invalid_request / method_not_found). Handler
 * HermesTuiRpcRefusals keep their code; other handler throws become
 * internal_error with the message only (no stack, no params echo).
 */
export async function handleHermesTuiRpc(
  methods: ReadonlyMap<string, HermesTuiRpcHandler>,
  envelope: unknown,
): Promise<HermesTuiRpcResponse> {
  const record = isRecord(envelope) ? envelope : {}
  const id = envelopeId(record["id"])
  const method = record["method"]
  if (typeof method !== "string" || method === "") {
    return { id, error: { code: "invalid_request", message: "hermes tui-gateway: envelope requires a string method" } }
  }
  const handler = methods.get(method)
  if (handler === undefined) {
    return { id, error: hermesTuiRpcMethodNotFound(method) }
  }
  const paramsRaw = record["params"]
  const params: Record<string, unknown> = isRecord(paramsRaw) ? paramsRaw : {}
  try {
    const result = await handler(params)
    return { id, result }
  } catch (err) {
    if (err instanceof HermesTuiRpcRefusal) {
      return { id, error: { code: err.code, message: err.message } }
    }
    return { id, error: { code: "internal_error", message: errText(err) } }
  }
}

export interface HermesTuiGatewayService {
  methods: Map<string, HermesTuiRpcHandler>
  methodNames: readonly string[]
  handle: (envelope: unknown) => Promise<HermesTuiRpcResponse>
}

export function createHermesTuiGatewayService(deps: HermesTuiGatewayDeps = {}): HermesTuiGatewayService {
  const methods = buildHermesTuiGatewayMethods(deps)
  return {
    methods,
    methodNames: HERMES_TUI_RPC_METHODS,
    handle: (envelope) => handleHermesTuiRpc(methods, envelope),
  }
}

export function createHermesTuiGatewayFeature(deps: HermesTuiGatewayDeps = {}): MicroFeature<Record<string, unknown>> {
  return defineFeature<Record<string, unknown>>({
    name: "hermes-tui-gateway",
    apiVersion: 1,
    provides: ["hermes-tui-gateway"],
    configSchema: {
      parse: (input: unknown) => (input !== null && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>) : {}),
    },
    init(ctx: FeatureContext<Record<string, unknown>>) {
      ctx.services.set("hermes-tui-gateway", createHermesTuiGatewayService(deps))
      ctx.log("hermes-tui-gateway ready", { methods: HERMES_TUI_RPC_METHODS.length })
      return {}
    },
  })
}
