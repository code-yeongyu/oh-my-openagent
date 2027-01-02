import { tool, type ToolDefinition } from "@opencode-ai/plugin/tool"
import type { PluginInput } from "@opencode-ai/plugin"
import type { OhMyOpenCodeConfig } from "../../../config/schema"
import { assertCanRaiseLimit } from "../limits"
import { evaluateSend, opensReplyTurn } from "../messaging"
import { assertBlindVerifier, buildVerificationKit, recordVerdict, type Finding } from "../verifier"
import { SwarmWorktrees } from "../worktree"
import { fail, json, openStore } from "./shared"
import type { NodeTier, SwarmNode } from "../types"

function node(id: string, tier: NodeTier, treeId: string, parentId: string | null, swarmId: string | null): SwarmNode {
  return { id, tier, treeId, parentId, swarmId }
}

export function createSendMessageTool(pluginConfig: OhMyOpenCodeConfig, ctx: PluginInput): ToolDefinition {
  return tool({
    description:
      "Send a swarm message under Capy routing rules: subagents report vertically to their parent only (sibling sends are rejected), crew threads hand off laterally (no_reply opens no reply turn), and Captains peer with Captains.",
    args: {
      swarm_id: tool.schema.string().describe("Swarm identifier"),
      from_id: tool.schema.string().describe("Sender node id"),
      from_tier: tool.schema.enum(["captain", "crew", "subagent"]).describe("Sender tier"),
      from_tree: tool.schema.string().describe("Sender subagent tree (root crew id)"),
      from_parent: tool.schema.string().optional().describe("Sender parent node id"),
      to_id: tool.schema.string().describe("Recipient node id"),
      to_tier: tool.schema.enum(["captain", "crew", "subagent"]).describe("Recipient tier"),
      to_tree: tool.schema.string().describe("Recipient subagent tree (root crew id)"),
      to_parent: tool.schema.string().optional().describe("Recipient parent node id"),
      body: tool.schema.string().describe("Message body"),
      no_reply: tool.schema.boolean().optional().describe("One-way handoff: records status without opening a reply turn"),
    },
    execute: async (args) => {
      try {
        const verdict = evaluateSend({
          from: node(args.from_id, args.from_tier, args.from_tree, args.from_parent ?? null, args.swarm_id),
          to: node(args.to_id, args.to_tier, args.to_tree, args.to_parent ?? null, args.swarm_id),
          body: args.body,
          noReply: args.no_reply ?? false,
        })
        if (!verdict.allowed) return json({ ok: false, allowed: false, error: verdict.reason })
        return json({ ok: true, allowed: true, handoff: verdict.handoff, opensReplyTurn: opensReplyTurn(verdict.handoff) })
      } catch (error) {
        return fail(error)
      }
    },
  })
}

export function createAskListTool(pluginConfig: OhMyOpenCodeConfig, ctx: PluginInput): ToolDefinition {
  return tool({
    description: "List typed Asks for a swarm. Decisions route through the Captain as Asks; files stay on Drive and state stays on Issues.",
    args: {
      swarm_id: tool.schema.string().describe("Swarm identifier"),
    },
    execute: async (args) => {
      try {
        const store = openStore({ ctx, pluginConfig, swarmId: args.swarm_id })
        const state = store.load()
        if (!state) return json({ ok: false, error: `swarm not found: ${args.swarm_id}` })
        return json({ ok: true, asks: state.asks })
      } catch (error) {
        return fail(error)
      }
    },
  })
}

export function createAskAnswerTool(pluginConfig: OhMyOpenCodeConfig, ctx: PluginInput): ToolDefinition {
  return tool({
    description:
      "Answer a swarm Ask. Approving an approval/limit-raise Ask applies its proposed limits and un-parks the fleet. Limit questions are person-only: actor must be \"user\" to approve a limit raise.",
    args: {
      swarm_id: tool.schema.string().describe("Swarm identifier"),
      ask_id: tool.schema.string().describe("Ask identifier"),
      status: tool.schema.enum(["approved", "rejected", "answered"]).describe("Resolution"),
      actor: tool.schema.string().describe("Who is answering: \"user\" for a person, otherwise the agent id"),
      answer: tool.schema.string().optional().describe("Free-text answer"),
    },
    execute: async (args) => {
      try {
        const store = openStore({ ctx, pluginConfig, swarmId: args.swarm_id })
        const state = store.load()
        if (!state) return json({ ok: false, error: `swarm not found: ${args.swarm_id}` })
        const ask = state.asks.find((a) => a.id === args.ask_id)
        if (!ask) return json({ ok: false, error: `ask not found: ${args.ask_id}` })
        if (args.status === "approved" && (ask.kind === "limit-raise" || ask.kind === "limit-exhausted")) {
          assertCanRaiseLimit(args.actor)
        }
        const updated = store.answerAsk(args.ask_id, args.status, args.answer ?? null)
        return json({ ok: true, ask: updated, state: store.load() })
      } catch (error) {
        return fail(error)
      }
    },
  })
}

export function createRaiseLimitTool(pluginConfig: OhMyOpenCodeConfig, ctx: PluginInput): ToolDefinition {
  return tool({
    description:
      "Open a limit-raise Ask with new proposed totals. The raise applies only when a person approves it (swarm_ask_answer with actor \"user\"); agents can never raise limits directly.",
    args: {
      swarm_id: tool.schema.string().describe("Swarm identifier"),
      spend_cap_usd: tool.schema.number().positive().optional().describe("Proposed new spend cap in USD"),
      crew_memory_gb: tool.schema.number().positive().optional().describe("Proposed new crew memory cap in GB"),
      allowed_models: tool.schema.array(tool.schema.string()).optional().describe("Proposed new model allowlist"),
      reason: tool.schema.string().optional().describe("Why the raise is needed"),
    },
    execute: async (args) => {
      try {
        const store = openStore({ ctx, pluginConfig, swarmId: args.swarm_id })
        const state = store.load()
        if (!state) return json({ ok: false, error: `swarm not found: ${args.swarm_id}` })
        const ask = store.addAsk({
          kind: "limit-raise",
          title: `Raise limits for ${args.swarm_id}`,
          body: args.reason ?? null,
          proposedLimits: {
            spendCapUsd: args.spend_cap_usd ?? state.limits.spendCapUsd,
            crewMemoryGb: args.crew_memory_gb ?? state.limits.crewMemoryGb,
            allowedModels: args.allowed_models ?? [...state.limits.allowedModels],
          },
        })
        return json({ ok: true, ask })
      } catch (error) {
        return fail(error)
      }
    },
  })
}

export function createVerifyTools(pluginConfig: OhMyOpenCodeConfig, ctx: PluginInput): Record<string, ToolDefinition> {
  const prepare = tool({
    description:
      "Freeze a blind verification kit from a finding: reproduction + control only, zero finder notes. Also allocates the verifier's fresh worktree and checks the verifier model is a different family than the finder.",
    args: {
      swarm_id: tool.schema.string().describe("Swarm identifier"),
      finding_id: tool.schema.string().describe("Finding identifier"),
      title: tool.schema.string().describe("Finding title"),
      finder_model: tool.schema.string().describe("Model that produced the finding, for example anthropic/claude-opus-4-5"),
      verifier_model: tool.schema.string().describe("Independent verifier model from another family, for example openai/gpt-5"),
      verifier_thread: tool.schema.string().describe("Verifier crew thread id (gets a fresh worktree)"),
      reproduction: tool.schema.string().describe("Frozen reproduction steps or script"),
      control: tool.schema.string().describe("Negative control that must stay clean"),
      finder_notes: tool.schema.string().optional().describe("Finder notes (accepted for provenance; never copied into the kit)"),
    },
    execute: async (args) => {
      try {
        const blind = assertBlindVerifier(args.finder_model, args.verifier_model)
        if (!blind.ok) return json({ ok: false, error: blind.reason })
        const finding: Finding = {
          id: args.finding_id,
          title: args.title,
          finderModel: args.finder_model,
          reproduction: args.reproduction,
          control: args.control,
          finderNotes: args.finder_notes ?? "",
        }
        const kit = buildVerificationKit(finding)
        const store = openStore({ ctx, pluginConfig, swarmId: args.swarm_id })
        const worktrees = new SwarmWorktrees({ projectRoot: ctx.directory, swarmRoot: store.root })
        const alloc = worktrees.ensureVerifierWorktree(args.verifier_thread)
        return json({ ok: true, kit, verifierWorktree: alloc.path })
      } catch (error) {
        return fail(error)
      }
    },
  })

  const record = tool({
    description:
      "Record a blind verification verdict. A finding is verified only when the reproduction succeeds beside a passing negative control, on a second model family.",
    args: {
      finding_id: tool.schema.string().describe("Finding identifier"),
      title: tool.schema.string().describe("Finding title"),
      finder_model: tool.schema.string().describe("Finder model"),
      verifier_model: tool.schema.string().describe("Verifier model (different family required)"),
      reproduction: tool.schema.string().describe("Frozen reproduction used"),
      control: tool.schema.string().describe("Negative control used"),
      reproduced: tool.schema.boolean().describe("Did the reproduction succeed?"),
      control_passed: tool.schema.boolean().describe("Did the control stay clean?"),
    },
    execute: async (args) => {
      try {
        const verdict = recordVerdict({
          finding: {
            id: args.finding_id,
            title: args.title,
            finderModel: args.finder_model,
            reproduction: args.reproduction,
            control: args.control,
            finderNotes: "",
          },
          verifierModel: args.verifier_model,
          reproduced: args.reproduced,
          controlPassed: args.control_passed,
        })
        return json({ ok: true, verdict })
      } catch (error) {
        return fail(error)
      }
    },
  })

  return { swarm_verify_prepare: prepare, swarm_verify_record: record }
}
