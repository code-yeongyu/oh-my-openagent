import type { HostConfig, V1Hooks } from "./host-types.ts"
import type { MicroFeature, Registration } from "./micro-feature.ts"
import { createFeatureContext, type ComposerDeps } from "./context.ts"

export class MicroFeatureRegistry {
  private readonly features: MicroFeature[] = []

  constructor(features: MicroFeature[] = []) {
    for (const f of features) this.register(f)
  }

  register(feature: MicroFeature): void {
    if (this.features.some((f) => f.name === feature.name)) return
    this.features.push(feature)
  }

  names(): string[] {
    return this.features.map((f) => f.name)
  }

  // Topo-sort by requires/provides; verified each call (ARCH §4), cycles throw.
  ordered(): MicroFeature[] {
    const byName = new Map(this.features.map((f) => [f.name, f]))
    const provider = new Map<string, string>()
    for (const f of this.features) for (const p of f.provides ?? []) provider.set(p, f.name)
    const state = new Map<string, "visiting" | "done">()
    const out: MicroFeature[] = []
    const visit = (f: MicroFeature, stack: string[]): void => {
      const s = state.get(f.name)
      if (s === "done") return
      if (s === "visiting") throw new Error(`micro-feature cycle: ${[...stack, f.name].join(" -> ")}`)
      state.set(f.name, "visiting")
      for (const req of f.requires ?? []) {
        const owner = provider.get(req) ?? (byName.has(req) ? req : undefined)
        if (owner) visit(byName.get(owner)!, [...stack, f.name])
      }
      state.set(f.name, "done")
      out.push(f)
    }
    for (const f of this.features) visit(f, [])
    return out
  }

  census(): { features: string[]; tools: string[]; agents: string[]; commands: string[]; mcps: string[]; skills: string[] } {
    const tools: string[] = [], agents: string[] = [], commands: string[] = [], mcps: string[] = [], skills: string[] = []
    for (const f of this.features) {
      tools.push(...(f.claims?.tools ?? []))
      agents.push(...(f.claims?.agents ?? []))
      commands.push(...(f.claims?.commands ?? []))
      mcps.push(...(f.claims?.mcps ?? []))
      skills.push(...(f.claims?.skills ?? []))
    }
    return { features: this.names(), tools, agents, commands, mcps, skills }
  }
}

export interface ComposeResult {
  hooks: V1Hooks
  registrations: Map<string, Registration>
  failures: Array<{ feature: string; error: string }>
  dispose: () => Promise<void>
}

export async function composeFeatures(
  registry: MicroFeatureRegistry,
  deps: ComposerDeps,
): Promise<ComposeResult> {
  const ctx = createFeatureContext(deps)
  const registrations = new Map<string, Registration>()
  const failures: ComposeResult["failures"] = []
  const hooks: V1Hooks = {}
  const disposers: Array<() => void | Promise<void>> = []

  const applyConfig = async (cfg: HostConfig): Promise<void> => {
    const reg = registrations.get("skills-runtime")
    const skills = (reg?.skills ?? {}) as Record<string, unknown>
    // Merge mcps registrations from every composed feature (registration
    // order; later features win on a key collision). Entry values are
    // spread as-is, so the lsp entry stays byte-for-byte identical to the
    // previous lsp-only merge; the doriterm entry from term-gateway joins
    // it declaratively (its local command is served by the host config,
    // not by an in-process entrypoint registered here).
    // Shape: write BOTH the flat cfg.mcp.<name> entries (V1 hosts consumed
    // that shape; original omo-opencode mcp-config-handler assigns
    // params.config.mcp = merged flat) AND cfg.mcp.servers.<name> (host v2
    // config Info is {timeout?, servers?} per @opencode/schema 2.5.1
    // config/mcp.d.ts; the sandbox opencode.json mcp.servers.rea entry is
    // what connected live). Existing cfg.mcp keys (timeout, user servers)
    // are preserved under both shapes; plugin entries win collisions.
    const mcp: Record<string, unknown> = {}
    for (const featureReg of registrations.values()) {
      Object.assign(mcp, (featureReg.mcps ?? {}) as Record<string, unknown>)
    }
    if (Object.keys(skills).length > 0 && cfg.agent && typeof cfg.agent === "object") {
      Object.assign(cfg.agent, skills)
    }
    if (Object.keys(mcp).length > 0) {
      const existing = (cfg.mcp ?? {}) as Record<string, unknown>
      const rawServers = existing["servers"]
      const existingServers =
        rawServers && typeof rawServers === "object" && !Array.isArray(rawServers)
          ? (rawServers as Record<string, unknown>)
          : {}
      cfg.mcp = { ...existing, ...mcp, servers: { ...existingServers, ...mcp } }
    }
  }
  hooks.config = applyConfig

  for (const feature of registry.ordered()) {
    if (deps.disabledFeatures?.has(feature.name)) continue
    if (deps.options?.["features"] && typeof deps.options["features"] === "object") {
      const flags = deps.options["features"] as Record<string, unknown>
      // explicit allowlist only when boolean false means disabled
      if (flags[feature.name] === false) continue
    }
    try {
      const reg = await feature.init(ctx.forFeature(feature))
      registrations.set(feature.name, reg)
      if (reg.dispose) disposers.push(reg.dispose)
      if (reg.tools) {
        hooks.tool = { ...(hooks.tool ?? {}), ...(reg.tools as Record<string, import("./host-types.ts").V1ToolDefinition>) }
      }
      for (const h of reg.hooks ?? []) {
        const key = slotToV1Hook(h.slot)
        if (!key) continue
        const prev = hooks[key] as ((...a: never[]) => unknown) | undefined
        hooks[key] = (async (...args: never[]) => {
          if (h.mode === "guard" && prev) await prev(...(args as never[]))
          let r: unknown
          if (h.slot === "request.context.rawMessages") {
            // V1 adaptation for the raw-messages slot (mirrors the
            // "request.context.messages" mapping to the same V1 hook):
            // V1 transform handlers receive (input{sessionID,messages},
            // output{messages}) and the host consumes output.messages
            // after the hook, so the raw contract aliases
            // raw.messages := output.messages (same array reference;
            // input.messages is only the seed when the host left
            // output.messages unset). In-place raw mutations therefore
            // land directly in the host-consumed output, and a handler
            // that replaces raw.messages wholesale has the replacement
            // written back to output.messages after it runs.
            const inputArg: unknown = args[0]
            const outputArg: unknown = args[1]
            const inputRec = inputArg && typeof inputArg === "object" ? (inputArg as Record<string, unknown>) : undefined
            const outputRec = outputArg && typeof outputArg === "object" ? (outputArg as Record<string, unknown>) : undefined
            const seeded = Array.isArray(outputRec?.["messages"])
              ? outputRec["messages"]
              : Array.isArray(inputRec?.["messages"])
                ? inputRec["messages"]
                : outputRec?.["messages"]
            const raw: Record<string, unknown> = { messages: seeded }
            r = await h.handler(args[0], raw as unknown as never)
            if (outputRec && Array.isArray(raw["messages"]) && raw["messages"] !== outputRec["messages"]) {
              outputRec["messages"] = raw["messages"]
            }
          } else {
            r = await h.handler(...args)
          }
          if (h.mode === "open" && prev) await prev(...(args as never[]))
          return r
        }) as never
      }
    } catch (err) {
      failures.push({ feature: feature.name, error: err instanceof Error ? err.message : String(err) })
    }
  }
  // Drain deferStartupWork queued during init, now that every feature has
  // registered. Failures are logged inside runDeferred, never thrown.
  await ctx.runDeferred()

  const dispose = async (): Promise<void> => {
    for (const d of [...disposers].reverse()) {
      try { await d() } catch { /* guarded dispose chain: one failure never blocks others */ }
    }
  }
  hooks.dispose = dispose
  return { hooks, registrations, failures, dispose }
}

export function slotToV1Hook(slot: string): string | undefined {
  const map: Record<string, string> = {
    "prompt.admission": "chat.message",
    "request.context.messages": "experimental.chat.messages.transform",
    "request.context.rawMessages": "experimental.chat.messages.transform",
    "request.context.system": "experimental.chat.system.transform",
    "request.context.params": "chat.params",
    "request.headers": "chat.headers",
    "tool.before": "tool.execute.before",
    "tool.after": "tool.execute.after",
    "tool.definition": "tool.definition",
    "command.before": "command.execute.before",
    event: "event",
    "session.compacting": "experimental.session.compacting",
    "compaction.autocontinue": "experimental.compaction.autocontinue",
    contributions: "config",
    lifecycle: "dispose",
  }
  return map[slot]
}
