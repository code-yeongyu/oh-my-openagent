import { tool, type ToolDefinition } from "@opencode-ai/plugin/tool"
import type { PluginInput } from "@opencode-ai/plugin"
import type { OhMyOpenCodeConfig } from "../../../config/schema"
import { fail, json, openDrive, openIssues } from "./shared"

export function createDriveWriteTool(pluginConfig: OhMyOpenCodeConfig, ctx: PluginInput): ToolDefinition {
  return tool({
    description:
      "Write to the swarm Drive (shared handoff store). Per-path CAS: pass expected_version to write only against the version you read. write_id makes retries idempotent across crashes.",
    args: {
      swarm_id: tool.schema.string().describe("Swarm identifier"),
      path: tool.schema.string().describe("Drive path, for example briefs/auth-boundary.md"),
      content: tool.schema.string().describe("File content"),
      author: tool.schema.string().describe("Writing thread or agent id"),
      write_id: tool.schema.string().describe("Unique id for this write; replaying it returns the original version"),
      expected_version: tool.schema.number().int().min(0).optional().describe("Required current version for CAS (omit to write unconditionally)"),
    },
    execute: async (args) => {
      try {
        const drive = openDrive({ ctx, pluginConfig, swarmId: args.swarm_id })
        const result = drive.write({
          path: args.path,
          content: args.content,
          author: args.author,
          writeId: args.write_id,
          expectedVersion: args.expected_version,
        })
        return json({ ok: true, path: args.path, ...result })
      } catch (error) {
        return fail(error)
      }
    },
  })
}

export function createDriveReadTool(pluginConfig: OhMyOpenCodeConfig, ctx: PluginInput): ToolDefinition {
  return tool({
    description: "Read a Drive file with its current CAS version and blob hash.",
    args: {
      swarm_id: tool.schema.string().describe("Swarm identifier"),
      path: tool.schema.string().describe("Drive path"),
    },
    execute: async (args) => {
      try {
        const drive = openDrive({ ctx, pluginConfig, swarmId: args.swarm_id })
        const read = drive.read(args.path)
        return json({ ok: true, path: args.path, ...read })
      } catch (error) {
        return fail(error)
      }
    },
  })
}

export function createDriveHistoryTool(pluginConfig: OhMyOpenCodeConfig, ctx: PluginInput): ToolDefinition {
  return tool({
    description: "List the per-path version history of a Drive file.",
    args: {
      swarm_id: tool.schema.string().describe("Swarm identifier"),
      path: tool.schema.string().describe("Drive path"),
    },
    execute: async (args) => {
      try {
        const drive = openDrive({ ctx, pluginConfig, swarmId: args.swarm_id })
        return json({ ok: true, path: args.path, history: drive.history(args.path) })
      } catch (error) {
        return fail(error)
      }
    },
  })
}

export function createIssueCreateTool(pluginConfig: OhMyOpenCodeConfig, ctx: PluginInput): ToolDefinition {
  return tool({
    description: "Create an Issue Board row. State lives here, not in chat.",
    args: {
      swarm_id: tool.schema.string().describe("Swarm identifier"),
      issue_id: tool.schema.string().describe("Issue identifier"),
      title: tool.schema.string().describe("Issue title"),
    },
    execute: async (args) => {
      try {
        const board = openIssues({ ctx, pluginConfig, swarmId: args.swarm_id })
        return json({ ok: true, issue: board.create(args.issue_id, args.title) })
      } catch (error) {
        return fail(error)
      }
    },
  })
}

export function createIssueClaimTool(pluginConfig: OhMyOpenCodeConfig, ctx: PluginInput): ToolDefinition {
  return tool({
    description:
      "Claim an issue atomically. Exactly one racer wins; losers get a refusal naming the current owner.",
    args: {
      swarm_id: tool.schema.string().describe("Swarm identifier"),
      issue_id: tool.schema.string().describe("Issue identifier"),
      owner: tool.schema.string().describe("Claiming thread or agent id"),
      thread_id: tool.schema.string().optional().describe("Crew thread id claiming the issue"),
    },
    execute: async (args) => {
      try {
        const board = openIssues({ ctx, pluginConfig, swarmId: args.swarm_id })
        const result = board.claim(args.issue_id, args.owner, args.thread_id ?? null)
        return json({ ok: true, ...result, ...(result.claimed ? {} : { refusal: `already claimed by ${result.owner}` }) })
      } catch (error) {
        return fail(error)
      }
    },
  })
}

export function createIssueUpdateTool(pluginConfig: OhMyOpenCodeConfig, ctx: PluginInput): ToolDefinition {
  return tool({
    description: "Transition an issue (open -> claimed -> done, or dropped). Invalid transitions are refused.",
    args: {
      swarm_id: tool.schema.string().describe("Swarm identifier"),
      issue_id: tool.schema.string().describe("Issue identifier"),
      status: tool.schema.enum(["open", "claimed", "done", "dropped"]).describe("New status"),
      owner: tool.schema.string().optional().describe("Owner for claimed/done states"),
    },
    execute: async (args) => {
      try {
        const board = openIssues({ ctx, pluginConfig, swarmId: args.swarm_id })
        if (args.status === "open") {
          return json({ ok: true, issue: board.release(args.issue_id, args.owner) })
        }
        return json({ ok: true, issue: board.updateStatus(args.issue_id, args.status, args.owner) })
      } catch (error) {
        return fail(error)
      }
    },
  })
}
