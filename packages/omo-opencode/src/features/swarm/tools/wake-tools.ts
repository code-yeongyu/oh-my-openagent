import { tool, type ToolDefinition } from "@opencode-ai/plugin/tool"
import type { PluginInput } from "@opencode-ai/plugin"
import type { OhMyOpenCodeConfig } from "../../../config/schema"
import { compactThreadRead, type ThreadMessage } from "../compact-read"
import type { WakeEventKind } from "../types"
import { WakeCoalescer } from "../wake-coalesce"
import { fail, json, openDrive } from "./shared"

const WAKE_KINDS: readonly WakeEventKind[] = ["complete", "progress", "failure", "refusal", "ask-open", "archive", "pr-merged"]

/**
 * Wake coalescing and compact parent reads as Captain tools. Wake
 * events are held per swarm for `wake_coalesce_ms` so nearby worker
 * finishes land in one Captain turn; urgent kinds (failure, refusal,
 * ask-open, archive, pr-merged) bypass the hold immediately. Compact
 * reads return only the header plus the newest messages; full logs
 * and media travel as Drive paths, never inline.
 */
export function createWakeTools(pluginConfig: OhMyOpenCodeConfig, ctx: PluginInput): Record<string, ToolDefinition> {
  const coalescers = new Map<string, WakeCoalescer>()
  const coalescerFor = (swarmId: string): WakeCoalescer => {
    const existing = coalescers.get(swarmId)
    if (existing) return existing
    const created = new WakeCoalescer({ holdMs: pluginConfig.swarm?.wake_coalesce_ms ?? 3000 })
    coalescers.set(swarmId, created)
    return created
  }

  const wakeEnqueue = tool({
    description:
      "Enqueue a worker wake event for the Captain. Non-urgent completions/progress are held briefly and coalesced into one Captain turn; failures, refusals, open Asks, archives, and PR merges wake immediately. Duplicates are deduped.",
    args: {
      swarm_id: tool.schema.string().describe("Swarm identifier"),
      thread_id: tool.schema.string().describe("Crew thread the event came from"),
      kind: tool.schema.enum(WAKE_KINDS).describe("Wake event kind"),
      summary: tool.schema.string().describe("One-line event summary"),
      at: tool.schema.number().optional().describe("Event timestamp in ms (defaults to now)"),
    },
    execute: async (args) => {
      try {
        const coalescer = coalescerFor(args.swarm_id)
        const verdict = coalescer.enqueue({
          kind: args.kind,
          threadId: args.thread_id,
          summary: args.summary,
          at: args.at ?? Date.now(),
        })
        return json({ ok: true, verdict, pending: coalescer.pendingCount() })
      } catch (error) {
        return fail(error)
      }
    },
  })

  const wakeFlush = tool({
    description:
      "Flush held wake events for a swarm: due events (hold elapsed) or all held events. Returns the coalesced batch the Captain should act on.",
    args: {
      swarm_id: tool.schema.string().describe("Swarm identifier"),
      mode: tool.schema.enum(["due", "all"]).optional().describe("Flush only due events or every held event (default due)"),
    },
    execute: async (args) => {
      try {
        const coalescer = coalescerFor(args.swarm_id)
        const events = args.mode === "all" ? coalescer.flushAll() : coalescer.flushDue()
        return json({ ok: true, events, pending: coalescer.pendingCount(), holdMs: coalescer.holdMs })
      } catch (error) {
        return fail(error)
      }
    },
  })

  const compactRead = tool({
    description:
      "Compact parent read of a worker thread: returns only the header plus the twelve newest messages, with Drive paths collected separately. Pass messages inline, or a Drive path to a JSON document ({title, messages}) written by the worker.",
    args: {
      swarm_id: tool.schema.string().describe("Swarm identifier"),
      drive_path: tool.schema.string().optional().describe("Drive path to a JSON thread export {title, messages}"),
      title: tool.schema.string().optional().describe("Thread title header (defaults to the Drive export title or swarm id)"),
      messages: tool.schema
        .array(
          tool.schema.object({
            role: tool.schema.string(),
            text: tool.schema.string(),
            drive_paths: tool.schema.array(tool.schema.string()).optional(),
          }),
        )
        .optional()
        .describe("Inline thread messages (ignored when drive_path is set)"),
      limit: tool.schema.number().int().positive().optional().describe("Newest messages to keep (default 12)"),
    },
    execute: async (args) => {
      try {
        let title = args.title ?? args.swarm_id
        let raw: readonly { role?: unknown; text?: unknown; drivePaths?: unknown; drive_paths?: unknown }[] = args.messages ?? []
        if (args.drive_path) {
          const drive = openDrive({ ctx, pluginConfig, swarmId: args.swarm_id })
          const parsed = JSON.parse(drive.read(args.drive_path).content) as {
            title?: unknown
            messages?: readonly { role?: unknown; text?: unknown; drivePaths?: unknown; drive_paths?: unknown }[]
          }
          if (typeof parsed.title === "string" && !args.title) title = parsed.title
          raw = parsed.messages ?? []
        }
        const messages: ThreadMessage[] = raw.map((m) => ({
          role: typeof m.role === "string" ? m.role : "unknown",
          text: typeof m.text === "string" ? m.text : "",
          drivePaths: [
            ...(Array.isArray(m.drivePaths) ? (m.drivePaths as string[]) : []),
            ...(Array.isArray(m.drive_paths) ? (m.drive_paths as string[]) : []),
          ],
        }))
        const read = compactThreadRead({ title, messages, limit: args.limit })
        return json({ ok: true, ...read })
      } catch (error) {
        return fail(error)
      }
    },
  })

  return { swarm_wake_enqueue: wakeEnqueue, swarm_wake_flush: wakeFlush, swarm_compact_read: compactRead }
}
