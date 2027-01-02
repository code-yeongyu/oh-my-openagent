import { tool, type ToolDefinition } from "@opencode-ai/plugin/tool"
import type { PluginInput } from "@opencode-ai/plugin"
import type { OhMyOpenCodeConfig } from "../../../config/schema"
import { CapyCloudClient, resolveCloudSettings } from "../cloud-client"
import { executeCodemode, runCodemodeBatch, type CodemodeCall } from "../codemode"
import { fail, json, openDrive, openIssues, openStore } from "./shared"

export function createSwarmExecuteTool(pluginConfig: OhMyOpenCodeConfig, ctx: PluginInput): ToolDefinition {
  return tool({
    description:
      "Codemode execute: run one sandboxed program against the swarm tools shim (tools.status, tools.driveWrite, tools.driveRead, tools.issueCreate, tools.issueClaim). Batch parallel calls with Promise.all and return only the filtered result; raw payloads stay out of history. Example: const s = await tools.status('my-swarm'); if (s.spentUsd > 0) return { halted: s.spentUsd }; return { status: s.status };",
    args: {
      swarm_id: tool.schema.string().describe("Swarm identifier the program operates on"),
      code: tool.schema.string().describe("Async program body. Use tools.* and return the filtered result."),
    },
    execute: async (args) => {
      try {
        const store = openStore({ ctx, pluginConfig, swarmId: args.swarm_id })
        const drive = openDrive({ ctx, pluginConfig, swarmId: args.swarm_id })
        const issues = openIssues({ ctx, pluginConfig, swarmId: args.swarm_id })
        const toolsShim = {
          status: async (swarmId: string) => openStore({ ctx, pluginConfig, swarmId }).load(),
          driveWrite: async (input: { path: string; content: string; author: string; writeId: string; expectedVersion?: number }) =>
            drive.write(input),
          driveRead: async (path: string) => drive.read(path),
          issueCreate: async (id: string, title: string) => issues.create(id, title),
          issueClaim: async (id: string, owner: string) => issues.claim(id, owner),
        }
        void store
        const result = await executeCodemode({ code: args.code, tools: toolsShim })
        return json({ ok: true, result })
      } catch (error) {
        return fail(error)
      }
    },
  })
}

export function createSwarmCodemodeBatchTool(pluginConfig: OhMyOpenCodeConfig, ctx: PluginInput): ToolDefinition {
  return tool({
    description:
      "Codemode batch: run bounded-parallel swarm calls in one turn with per-call keep-selectors, returning byte counters so the Captain sees compression instead of raw payloads.",
    args: {
      swarm_id: tool.schema.string().describe("Swarm identifier"),
      calls: tool.schema
        .array(
          tool.schema.object({
            name: tool.schema.enum(["status", "drive_read", "drive_history", "issue_get"]).describe("Swarm call name"),
            args: tool.schema.record(tool.schema.string(), tool.schema.unknown()).describe("Call arguments"),
            keep: tool.schema.array(tool.schema.string()).optional().describe("Dot-path selectors to keep from each result"),
          }),
        )
        .describe("Calls to batch"),
    },
    execute: async (args) => {
      try {
        const batch = await runCodemodeBatch({
          calls: args.calls as readonly CodemodeCall[],
          maxParallel: pluginConfig.swarm?.codemode_max_parallel ?? 16,
          dispatch: async (call) => {
            const a = call.args as Record<string, string>
            if (call.name === "status") return openStore({ ctx, pluginConfig, swarmId: args.swarm_id }).load()
            if (call.name === "drive_read") return openDrive({ ctx, pluginConfig, swarmId: args.swarm_id }).read(a["path"] ?? "")
            if (call.name === "drive_history") return openDrive({ ctx, pluginConfig, swarmId: args.swarm_id }).history(a["path"] ?? "")
            if (call.name === "issue_get") return openIssues({ ctx, pluginConfig, swarmId: args.swarm_id }).get(a["issue_id"] ?? "")
            return { error: `unknown codemode call ${call.name}` }
          },
        })
        return json({ ok: true, ...batch })
      } catch (error) {
        return fail(error)
      }
    },
  })
}

export function createSwarmCloudTools(pluginConfig: OhMyOpenCodeConfig): Record<string, ToolDefinition> {
  const status = tool({
    description:
      "Report swarm backend mode. Local mode (default) stores everything under .omo/swarm on this machine and never touches the network. Cloud mode uses the Capy API with the user's credentials (config swarm.cloud_* or CAPY_* env).",
    args: {},
    execute: async () => {
      const settings = resolveCloudSettings(pluginConfig.swarm)
      return json({
        ok: true,
        mode: settings.enabled ? "cloud" : "local",
        configured: settings.configured,
        hasApiKey: Boolean(settings.apiKey),
        orgId: settings.orgId,
        captainId: settings.captainId,
      })
    },
  })

  const goalCreate = tool({
    description: "Cloud mode only: create a goal on the Capy Captain backend (POST /orgs/:orgId/captains/:captainId/goals).",
    args: {
      payload: tool.schema.record(tool.schema.string(), tool.schema.unknown()).describe("Goal payload for the Capy API"),
    },
    execute: async (args) => {
      try {
        const client = new CapyCloudClient(resolveCloudSettings(pluginConfig.swarm))
        if (!client.settings.configured) return json({ ok: false, error: "cloud mode is not configured; set swarm.cloud_* config or CAPY_* env" })
        return json({ ok: true, goal: await client.createGoal(args.payload) })
      } catch (error) {
        return fail(error)
      }
    },
  })

  const goalList = tool({
    description: "Cloud mode only: list goals on the Capy Captain backend.",
    args: {},
    execute: async () => {
      try {
        const client = new CapyCloudClient(resolveCloudSettings(pluginConfig.swarm))
        if (!client.settings.configured) return json({ ok: false, error: "cloud mode is not configured; set swarm.cloud_* config or CAPY_* env" })
        return json({ ok: true, goals: await client.listGoals() })
      } catch (error) {
        return fail(error)
      }
    },
  })

  return { swarm_cloud_status: status, swarm_cloud_goal_create: goalCreate, swarm_cloud_goal_list: goalList }
}
