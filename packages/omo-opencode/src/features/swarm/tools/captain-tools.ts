import { tool, type ToolDefinition } from "@opencode-ai/plugin/tool"
import type { PluginInput } from "@opencode-ai/plugin"
import type { OhMyOpenCodeConfig } from "../../../config/schema"
import { proposePlan, replan } from "../captain"
import { checkDispatch, isParkedAtCap, spendFraction } from "../limits"
import { SwarmWorktrees } from "../worktree"
import { fail, json, openStore } from "./shared"
import type { SwarmLimits } from "../types"

function limitsOf(pluginConfig: OhMyOpenCodeConfig, args: {
  readonly spend_cap_usd?: number
  readonly crew_memory_gb?: number
  readonly allowed_models?: readonly string[]
}): SwarmLimits {
  return {
    spendCapUsd: args.spend_cap_usd ?? pluginConfig.swarm?.default_spend_cap_usd ?? null,
    crewMemoryGb: args.crew_memory_gb ?? pluginConfig.swarm?.default_crew_memory_gb ?? null,
    allowedModels: args.allowed_models ?? pluginConfig.swarm?.default_allowed_models ?? [],
  }
}

export function createSwarmCreateTool(pluginConfig: OhMyOpenCodeConfig, ctx: PluginInput): ToolDefinition {
  return tool({
    description:
      "Create a Capy-style swarm: the Captain proposes limits and waits for approval before any worker launches. Returns the plan tiers (pilot/suggested/extended/custom) and an approval Ask. Large sweeps force a pilot probe first.",
    args: {
      swarm_id: tool.schema.string().describe("Swarm identifier (safe path segment)"),
      goal: tool.schema.string().describe("Concrete objective for the Captain"),
      verification_bar: tool.schema.string().optional().describe("Verification bar every finding must meet (for example: reproduced exploit plus negative control)"),
      spend_cap_usd: tool.schema.number().positive().optional().describe("Proposed total spend cap in USD"),
      crew_memory_gb: tool.schema.number().positive().optional().describe("Proposed concurrent crew memory cap in GB"),
      allowed_models: tool.schema.array(tool.schema.string()).optional().describe("Approved model allowlist, for example [anthropic/claude-opus-4-5, openai/gpt-5]"),
      open_issue_count: tool.schema.number().int().min(0).optional().describe("Planned issue count used to decide whether a pilot probe is forced"),
    },
    execute: async (args) => {
      try {
        const probeThreshold = pluginConfig.swarm?.pilot_threshold_issues ?? 20
        const probeFirst = pluginConfig.swarm?.probe_first ?? true
        const suggestedSpend = args.spend_cap_usd ?? pluginConfig.swarm?.default_spend_cap_usd ?? 500
        const suggestedMemory = args.crew_memory_gb ?? pluginConfig.swarm?.default_crew_memory_gb ?? 64
        const tiers = proposePlan({
          openIssueCount: args.open_issue_count ?? 0,
          suggestedSpendUsd: suggestedSpend,
          suggestedCrewMemoryGb: suggestedMemory,
          pilotThresholdIssues: probeThreshold,
          probeFirst,
        })
        const store = openStore({ ctx, pluginConfig, swarmId: args.swarm_id })
        const proposed = limitsOf(pluginConfig, args)
        const state = store.create({
          goal: args.goal,
          verificationBar: args.verification_bar ?? null,
          limits: proposed,
          status: "awaiting_approval",
        })
        const ask = store.addAsk({
          kind: "approval",
          title: `Approve swarm ${args.swarm_id}`,
          body: `Goal: ${args.goal}\nTiers: ${tiers.map((t) => `${t.name} $${t.spendCapUsd} / ${t.crewMemoryGb}GB${t.probeFirst ? " (probe first)" : ""}`).join("; ")}`,
          proposedLimits: proposed,
        })
        return json({ ok: true, status: state.status, tiers, ask, limits: proposed })
      } catch (error) {
        return fail(error)
      }
    },
  })
}

export function createSwarmStatusTool(pluginConfig: OhMyOpenCodeConfig, ctx: PluginInput): ToolDefinition {
  return tool({
    description: "Read durable swarm state and the Captain's deterministic re-plan from committed rows.",
    args: {
      swarm_id: tool.schema.string().describe("Swarm identifier"),
    },
    execute: async (args) => {
      try {
        const store = openStore({ ctx, pluginConfig, swarmId: args.swarm_id })
        const state = store.load()
        if (!state) return json({ ok: false, error: `swarm not found: ${args.swarm_id}` })
        return json({
          ok: true,
          id: state.id,
          goal: state.goal,
          verificationBar: state.verificationBar,
          status: state.status,
          limits: state.limits,
          spentUsd: state.spentUsd,
          spendFraction: spendFraction(state.limits, state.spentUsd),
          runningMemoryGb: state.runningMemoryGb,
          crew: state.crew,
          openAsks: state.asks.filter((a) => a.status === "open"),
          replan: replan(state),
        })
      } catch (error) {
        return fail(error)
      }
    },
  })
}

export function createSwarmLaunchCrewTool(pluginConfig: OhMyOpenCodeConfig, ctx: PluginInput): ToolDefinition {
  return tool({
    description:
      "Launch one crew thread in its own isolated worktree (the local VM). Runs the deterministic Captain checks first: approved model allowlist, spend below cap, and crew-memory headroom. Blocked launches return the refusal reason and park the fleet at 100% spend with one Ask.",
    args: {
      swarm_id: tool.schema.string().describe("Swarm identifier"),
      crew_id: tool.schema.string().describe("Crew thread identifier"),
      title: tool.schema.string().describe("Crew task title"),
      model: tool.schema.string().describe("Model for this crew thread, for example anthropic/claude-opus-4-5"),
      memory_gb: tool.schema.number().positive().optional().describe("Crew VM memory in GB (default from config)"),
      isolated: tool.schema.boolean().optional().describe("Force a fresh isolated worktree instead of sharing the parent crew worktree"),
      parent_crew_id: tool.schema.string().optional().describe("Parent crew thread whose worktree is shared by default"),
    },
    execute: async (args) => {
      try {
        const store = openStore({ ctx, pluginConfig, swarmId: args.swarm_id })
        const state = store.load()
        if (!state) return json({ ok: false, error: `swarm not found: ${args.swarm_id}` })
        if (state.status === "awaiting_approval") {
          return json({ ok: false, error: "swarm plan is awaiting approval; resolve the approval Ask before launching crew" })
        }
        const memoryGb = args.memory_gb ?? pluginConfig.swarm?.crew_vm_memory_gb ?? 8
        const running = state.crew.filter((c) => c.status === "running").length
        const maxCrew = pluginConfig.swarm?.max_concurrent_crews ?? 32
        const block = checkDispatch({
          limits: state.limits,
          spentUsd: state.spentUsd,
          runningMemoryGb: state.runningMemoryGb,
          model: args.model,
          nextCrewMemoryGb: memoryGb,
        })
        if (block.blocked || running >= maxCrew) {
          const reason = block.blocked ? `${block.reason}: ${block.detail}` : `crew concurrency ${running} reached max_concurrent_crews=${maxCrew}`
          store.addAsk({
            kind: "decision",
            title: `Launch blocked: ${args.crew_id}`,
            body: reason,
            proposedLimits: null,
          })
          return json({ ok: false, blocked: true, error: reason })
        }
        const parent = args.parent_crew_id ? state.crew.find((c) => c.id === args.parent_crew_id) : undefined
        const worktrees = new SwarmWorktrees({ projectRoot: ctx.directory, swarmRoot: store.root })
        const alloc = worktrees.ensureThreadWorktree({
          threadId: args.crew_id,
          parentWorktreePath: parent?.worktreePath ?? null,
          isolated: args.isolated ?? false,
        })
        const next = store.mutate((s) => ({
          ...s,
          runningMemoryGb: s.runningMemoryGb + memoryGb,
          crew: [
            ...s.crew,
            {
              id: args.crew_id,
              title: args.title,
              model: args.model,
              memoryGb,
              worktreePath: alloc.path,
              isolated: alloc.isolated,
              parentCrewId: args.parent_crew_id ?? null,
              status: "running" as const,
            },
          ],
        }))
        return json({ ok: true, crewId: args.crew_id, worktreePath: alloc.path, isolated: alloc.isolated, status: next.status })
      } catch (error) {
        return fail(error)
      }
    },
  })
}

export function createSwarmRecordSpendTool(pluginConfig: OhMyOpenCodeConfig, ctx: PluginInput): ToolDefinition {
  return tool({
    description:
      "Record spend against the swarm ledger. Reaching the cap parks the fleet cleanly and opens exactly one limit Ask; only a person can raise the cap afterwards.",
    args: {
      swarm_id: tool.schema.string().describe("Swarm identifier"),
      amount_usd: tool.schema.number().positive().describe("Spend to record in USD"),
      note: tool.schema.string().optional().describe("What the spend paid for"),
    },
    execute: async (args) => {
      try {
        const store = openStore({ ctx, pluginConfig, swarmId: args.swarm_id })
        const state = store.load()
        if (!state) return json({ ok: false, error: `swarm not found: ${args.swarm_id}` })
        const spentUsd = state.spentUsd + args.amount_usd
        const parked = isParkedAtCap(state.limits, spentUsd)
        store.mutate((s) => ({ ...s, spentUsd, status: parked ? "parked" : s.status }))
        let ask = null
        if (parked) {
          ask = store.addAsk({
            kind: "limit-exhausted",
            title: `Spend cap reached for ${args.swarm_id}`,
            body: `Spent $${spentUsd.toFixed(2)} against cap $${state.limits.spendCapUsd ?? "none"}. Fleet parked; a person must raise the limit to continue.${args.note ? ` Last spend: ${args.note}` : ""}`,
            proposedLimits: null,
          })
        }
        return json({ ok: true, spentUsd, parked, ask })
      } catch (error) {
        return fail(error)
      }
    },
  })
}
