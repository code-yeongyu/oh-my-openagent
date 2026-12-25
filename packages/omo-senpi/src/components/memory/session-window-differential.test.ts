import { onTestFinished, describe, expect, test } from "bun:test"
import { readFileSync, writeFileSync } from "node:fs"
import { mkdtemp, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import type { GitMemoryRepo, RecallDocument } from "@oh-my-opencode/memory-core"

import { SessionManager } from "../../senpi-test-runtime"
import type { MemoryIdentityContext } from "./context"
import { createKibitzerEventStream } from "./kibitzer/events"
import { toolArgsText } from "./kibitzer/events-payload"
import { memorySettings } from "./memory.test-support"
import { createProjectSourceMentions } from "./project-recall-mentions"
import { createMemoryRecallWiring, type CollectedRecallCandidates } from "./recall-wiring"
import { DRAINS_PATH, KUBERNETES_PROMPT, ROLLOUTS_PATH, fixture } from "./recall-wiring.test-support"
import { judgeTranscript, newestAssistant, userTexts } from "./recall-session-read.test-support"
import {
  createTranscriptMentionIndex,
  excludedPathsByWindowScan,
  RECALL_PATH_ENTRY_WINDOW,
  type MentionDocument,
} from "./recall-transcript-mentions"
import { forgetSessionWindow, readSessionWindow, sessionWindowOf } from "./session-window"
import {
  assistantMessage,
  mulberry32,
  ownedAssistantMessage,
  toolResultMessage,
  userMessage,
} from "./session-window.test-support"

type HookKind = "prompt" | "tool_call" | "tool_result"
type StepKind = HookKind | "streaming" | "branch_switch" | "compaction" | "context_edit" | "fork" | "reload"

const RUNBOOK_PATH = "reference/deploy-runbook.md"
const DOC_PATHS = [ROLLOUTS_PATH, DRAINS_PATH] as const
const MENTION_DOCUMENTS: readonly MentionDocument[] = [...DOC_PATHS, RUNBOOK_PATH].map((path) => ({ path }))
const PROJECT_DOCUMENTS: readonly RecallDocument[] = [...DOC_PATHS, RUNBOOK_PATH].map((path) => ({
  path,
  description: `description for ${path}`,
  body: `body for ${path}`,
}))

interface SessionWatch {
  readonly manager: SessionManager
  readonly read: SessionManager
  readonly ctx: { readonly sessionManager: SessionManager }
  grow(delta: string): void
  readonly scratch: { readonly sessionManager: SessionManager }
  readonly incremental: ReturnType<typeof createMemoryRecallWiring>
  readonly oracle: ReturnType<typeof createMemoryRecallWiring>
  readonly incrementalStream: ReturnType<typeof createKibitzerEventStream>
  readonly oracleStream: ReturnType<typeof createKibitzerEventStream>
  readonly mentionIndex: ReturnType<typeof createTranscriptMentionIndex>
  readonly projectIndex: ReturnType<typeof createProjectSourceMentions>
  readonly source: (sessionId: string, path: string) => string | undefined
}

function boundManager(manager: SessionManager): SessionManager {
  return new Proxy(manager, {
    get(target, property) {
      const value: unknown = Reflect.get(target, property, target)
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value
    },
  }) as SessionManager
}

function promptPayload(prompt: string): unknown {
  return { type: "before_agent_start", prompt }
}

function toolCallPayload(toolCallId: string, input: Record<string, unknown>): unknown {
  return { type: "tool_call", toolCallId, toolName: "read", input }
}

function toolResultPayload(toolCallId: string, text: string): unknown {
  return { type: "tool_result", toolCallId, toolName: "read", content: [{ type: "text", text }], isError: false }
}

function feed(
  stream: ReturnType<typeof createKibitzerEventStream>,
  hook: HookKind,
  payload: unknown,
  position: Parameters<ReturnType<typeof createKibitzerEventStream>["onPrompt"]>[1],
): void {
  switch (hook) {
    case "prompt":
      stream.onPrompt(payload, position)
      return
    case "tool_call":
      stream.onToolCall(payload, position)
      return
    case "tool_result":
      stream.onToolResult(payload, position)
      return
    default:
      ;(hook) satisfies never
  }
}

function comparable(collected: CollectedRecallCandidates | undefined): unknown {
  if (collected === undefined) return undefined
  return {
    sessionId: collected.sessionId,
    maxItems: collected.maxItems,
    candidates: collected.candidates,
    transcript: collected.transcript,
    surfaced: [...collected.surfaced].sort(),
  }
}

function wiringFor(repo: GitMemoryRepo, context: MemoryIdentityContext): ReturnType<typeof createMemoryRecallWiring> {
  return createMemoryRecallWiring({
    resolveContext: () => context,
    resolveSettings: () => memorySettings(),
    createRepo: () => repo,
    env: {},
  })
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

/** A manager view whose reads materialize fresh entries, and where the newest leaf can grow in place. */
function streamingSource(manager: SessionManager): {
  readonly read: SessionManager
  grow(delta: string): void
} {
  const extras = new Map<string, string>()
  const apply = (entry: unknown): unknown => {
    if (!isRecord(entry) || typeof entry.id !== "string") return entry
    const extra = extras.get(entry.id)
    if (extra === undefined) return entry
    const clone: unknown = JSON.parse(JSON.stringify(entry))
    if (isRecord(clone) && isRecord(clone.message)) {
      const content = clone.message.content
      if (Array.isArray(content)) content.push({ type: "text", text: extra })
      else if (typeof content === "string") clone.message.content = [{ type: "text", text: `${content}${extra}` }]
    }
    return clone
  }
  const read = new Proxy(manager, {
    get(target, property) {
      if (property === "getBranch") {
        return async (...args: unknown[]) => {
          const entries = await (target.getBranch as (...a: unknown[]) => Promise<unknown[]>).apply(target, args)
          return entries.map(apply)
        }
      }
      if (property === "getEntry") {
        return async (...args: unknown[]) =>
          apply(await (target.getEntry as (...a: unknown[]) => Promise<unknown>).apply(target, args))
      }
      const value: unknown = Reflect.get(target, property, target)
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value
    },
  }) as SessionManager
  return {
    read,
    grow(delta) {
      const leaf = manager.getLeafId()
      if (leaf === null) return
      extras.set(leaf, `${extras.get(leaf) ?? ""}${delta}`)
    },
  }
}

describe("session window incremental read", () => {
  test("#given a generated prompt tool call result streaming switch compaction context edit fork and reload sequence #when the watcher reads after each step #then events candidates excluded paths and judge transcript equal the full-branch computation", async () => {
    const tempDirs: string[] = []
    onTestFinished(() => Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true }))))
    const { repo, context } = await fixture(tempDirs, [
      {
        relativePath: RUNBOOK_PATH,
        content:
          "---\ndescription: Deployment health endpoint checklist\n---\nCheck the deployment health endpoint before any rollout.\n",
      },
    ])
    const root = await realpath(await mkdtemp(join(tmpdir(), "omo-session-window-diff-")))
    onTestFinished(() => rm(root, { recursive: true, force: true }))
    const manager = SessionManager.create(root, join(root, "sessions"))
    onTestFinished(() => manager.dispose())
    const source = (_sessionId: string, path: string) => `/vault/${path}`
    const streaming = streamingSource(manager)
    const watchState: SessionWatch = {
      manager,
      read: streaming.read,
      ctx: { sessionManager: streaming.read },
      grow: (delta) => streaming.grow(delta),
      scratch: { sessionManager: boundManager(streaming.read) },
      incremental: wiringFor(repo, context),
      oracle: wiringFor(repo, context),
      incrementalStream: createKibitzerEventStream({ now: () => 1 }),
      oracleStream: createKibitzerEventStream({ now: () => 1 }),
      mentionIndex: createTranscriptMentionIndex(),
      projectIndex: createProjectSourceMentions(source),
      source,
    }
    let candidateSteps = 0

    async function watch(
      label: string,
      hook: HookKind,
      payload: unknown,
      extraTexts: readonly string[],
    ): Promise<void> {
      const window = await readSessionWindow(watchState.ctx)
      if (window === undefined) throw new Error(`${label}: expected a session window`)
      const full = await watchState.read.getBranch()
      const oracle = sessionWindowOf(window.id, full)

      expect({ label, id: window.id }).toEqual({ label, id: watchState.manager.getSessionId() })
      expect({ label, cursor: window.cursor }).toEqual({ label, cursor: full.length })
      expect({ label, newestAssistant: window.newestAssistant }).toEqual({
        label,
        newestAssistant: newestAssistant(full),
      })
      expect({ label, userTexts: window.userTexts }).toEqual({ label, userTexts: userTexts(full) })
      expect({ label, judgeTranscript: window.judgeTranscript }).toEqual({
        label,
        judgeTranscript: judgeTranscript(full),
      })
      expect({ label, mentionWindow: JSON.stringify(window.mentionWindow) }).toEqual({
        label,
        mentionWindow: JSON.stringify(full.slice(-RECALL_PATH_ENTRY_WINDOW)),
      })
      expect({ label, window }).toEqual({ label, window: oracle })
      forgetSessionWindow(watchState.scratch)
      const fromScratch = await readSessionWindow(watchState.scratch)
      expect({ label, window: fromScratch }).toEqual({ label, window })

      const excluded = watchState.mentionIndex.excludedPaths({
        sessionId: window.id,
        entries: window.mentionWindow,
        documents: MENTION_DOCUMENTS,
      })
      const oracleExcluded = excludedPathsByWindowScan(full.slice(-RECALL_PATH_ENTRY_WINDOW), MENTION_DOCUMENTS)
      expect({ label, excluded: [...excluded].sort() }).toEqual({ label, excluded: [...oracleExcluded].sort() })

      const projectExcluded = watchState.projectIndex.excludedPaths(window.id, window.mentionWindow, PROJECT_DOCUMENTS)
      const freshProject = createProjectSourceMentions(watchState.source)
      const oracleProjectExcluded = freshProject.excludedPaths(
        window.id,
        full.slice(-RECALL_PATH_ENTRY_WINDOW),
        PROJECT_DOCUMENTS,
      )
      expect({ label, projectExcluded: [...projectExcluded].sort() }).toEqual({
        label,
        projectExcluded: [...oracleProjectExcluded].sort(),
      })

      const collected = await watchState.incremental.collectCandidatesFromSnapshot(window, extraTexts)
      const oracleCollected = await watchState.oracle.collectCandidatesFromSnapshot(oracle, extraTexts)
      expect({ label, collected: comparable(collected) }).toEqual({ label, collected: comparable(oracleCollected) })
      if (collected !== undefined && collected.candidates.length > 0) candidateSteps += 1

      feed(watchState.incrementalStream, hook, payload, window)
      feed(watchState.oracleStream, hook, payload, { cursor: full.length, newestAssistant: newestAssistant(full) })
      expect({ label, events: JSON.stringify(watchState.incrementalStream.peek()) }).toEqual({
        label,
        events: JSON.stringify(watchState.oracleStream.peek()),
      })
    }

    const rng = mulberry32(0x17918)
    const randomOf = <T>(items: readonly T[]): T => {
      const item = items[Math.floor(rng() * items.length)]
      if (item === undefined) throw new Error("empty choice")
      return item
    }
    const mentionable = (text: string): string => {
      const roll = rng()
      if (roll < 0.22) return `${text} Read ${randomOf(DOC_PATHS)} now.`
      if (roll < 0.32) return `${text} Read /vault/${ROLLOUTS_PATH} for the runbook.`
      if (roll < 0.45) return `${text} ${KUBERNETES_PROMPT}.`
      return text
    }
    const rollKind = (): StepKind => {
      const roll = rng()
      if (roll < 0.24) return "prompt"
      if (roll < 0.5) return "tool_call"
      if (roll < 0.68) return "tool_result"
      if (roll < 0.74) return "streaming"
      if (roll < 0.8) return "branch_switch"
      if (roll < 0.86) return "compaction"
      if (roll < 0.92) return "context_edit"
      if (roll < 0.96) return "reload"
      return "fork"
    }

    for (let index = 0; index < 12; index += 1) {
      manager.appendMessage(userMessage(mentionable(`base question ${index} ${KUBERNETES_PROMPT}`)))
      manager.appendMessage(assistantMessage(mentionable(`base answer ${index}`)))
    }
    await watch("initial", "prompt", promptPayload("hello"), ["hello"])

    const required: readonly StepKind[] = ["streaming", "branch_switch", "compaction", "context_edit", "reload", "fork"]
    const plan: StepKind[] = [...required, ...Array.from({ length: 42 }, () => rollKind())]
    for (let index = plan.length - 1; index > 0; index -= 1) {
      const swap = Math.floor(rng() * (index + 1))
      const current = plan[index]
      const other = plan[swap]
      if (current !== undefined && other !== undefined) {
        plan[index] = other
        plan[swap] = current
      }
    }

    const executed: Record<StepKind, number> = {
      prompt: 0,
      tool_call: 0,
      tool_result: 0,
      streaming: 0,
      branch_switch: 0,
      compaction: 0,
      context_edit: 0,
      reload: 0,
      fork: 0,
    }
    let calls = 0
    let prompts = 0

    const editableMessage = async (): Promise<{ readonly id: string } | undefined> => {
      const branch = await manager.getBranch()
      const candidates = branch.filter((entry) => {
        if (entry.type !== "message") return false
        const role = entry.message.role
        return role === "user" || role === "assistant" || role === "toolResult"
      })
      if (candidates.length === 0) return undefined
      return randomOf(candidates)
    }

    for (const [index, kind] of plan.entries()) {
      const label = `${kind}-${index}`
      executed[kind] += 1
      switch (kind) {
        case "prompt": {
          if (index % 5 === 0) manager.appendCustomEntry("omo-kibitzer:gate", { version: 1, status: "skipped" })
          if (index % 7 === 0) {
            manager.appendCustomMessageEntry(
              "omo-kibitzer:recall",
              `<recalled-memory>${KUBERNETES_PROMPT} ${ROLLOUTS_PATH}</recalled-memory>`,
              false,
            )
          }
          const base = `how do we ${KUBERNETES_PROMPT} in step ${index}`
          const prompt =
            prompts % 3 === 0 ? `remind me about the deployment health endpoint checklist ${base}` : mentionable(base)
          prompts += 1
          manager.appendMessage(userMessage(prompt))
          await watch(label, "prompt", promptPayload(prompt), [prompt])
          break
        }
        case "tool_call": {
          const callId = `call-${++calls}`
          const path = rng() < 0.5 ? randomOf(DOC_PATHS) : "src/app.ts"
          manager.appendMessage(
            assistantMessage(mentionable(`checking step ${index}`), { id: callId, name: "read", arguments: { path } }),
          )
          const payload = toolCallPayload(callId, { path })
          await watch(label, "tool_call", payload, [toolArgsText("read", { path })])
          break
        }
        case "tool_result": {
          const callId = `call-${Math.max(1, calls)}`
          const text = mentionable(`tool output ${index}`)
          manager.appendMessage(toolResultMessage(callId, text))
          await watch(label, "tool_result", toolResultPayload(callId, text), [])
          break
        }
        case "streaming": {
          const content: { type: "text"; text: string }[] = [{ type: "text", text: `streaming draft ${index}` }]
          manager.appendOwnedMessage(ownedAssistantMessage(content))
          const callId = `call-stream-${index}`
          await watch(`${label}-first`, "tool_call", toolCallPayload(callId, { path: "src/app.ts" }), [])
          // the newest leaf grows in place and the next read is at the same position
          watchState.grow(` then read ${DRAINS_PATH}`)
          await watch(`${label}-grown`, "tool_call", toolCallPayload(callId, { path: "src/app.ts" }), [])
          // grow it again without a read, then append the next entry: the settled tail must be re-read
          watchState.grow(` and ${ROLLOUTS_PATH}`)
          const text = mentionable(`result after streaming ${index}`)
          manager.appendMessage(toolResultMessage(callId, text))
          await watch(`${label}-result`, "tool_result", toolResultPayload(callId, text), [])
          break
        }
        case "branch_switch": {
          const branch = await manager.getBranch()
          const messages = branch.filter((entry) => entry.type === "message")
          const target = messages[Math.max(0, messages.length - 2)]
          if (target !== undefined) manager.branch(target.id)
          manager.appendMessage(assistantMessage(mentionable(`after switch ${index}`)))
          await watch(label, "tool_call", toolCallPayload(`call-switch-${index}`, { path: randomOf(DOC_PATHS) }), [])
          break
        }
        case "compaction": {
          const branch = await manager.getBranch()
          const messages = branch.filter((entry) => entry.type === "message")
          const kept = messages[Math.max(0, messages.length - 3)]
          if (kept !== undefined) manager.appendCompaction("summary of earlier turns", kept.id, 1000)
          await watch(label, "tool_call", toolCallPayload(`call-compact-${index}`, { path: "src/app.ts" }), [])
          manager.appendMessage(assistantMessage(mentionable(`after compaction ${index}`)))
          await watch(
            `${label}-after`,
            "tool_call",
            toolCallPayload(`call-compact-${index}`, { path: "src/app.ts" }),
            [],
          )
          break
        }
        case "context_edit": {
          const target = await editableMessage()
          if (target !== undefined) {
            const replacement =
              index % 2 === 0
                ? { content: [{ type: "text" as const, text: mentionable(`edited content ${index}`) }] }
                : null
            manager.appendContextEdit(target.id, replacement)
          }
          await watch(label, "tool_call", toolCallPayload(`call-edit-${index}`, { path: "src/app.ts" }), [])
          break
        }
        case "fork": {
          const leaf = manager.getLeafId()
          if (leaf !== null) await manager.createBranchedSession(leaf)
          await watch(label, "prompt", promptPayload(KUBERNETES_PROMPT), [KUBERNETES_PROMPT])
          break
        }
        case "reload": {
          const branch = await manager.getBranch()
          const targets = branch.filter((entry) => entry.type === "message")
          const target = targets.length === 0 ? undefined : randomOf(targets)
          const file = manager.getSessionFile()
          if (file !== undefined && target !== undefined) {
            const lines = readFileSync(file, "utf8").trimEnd().split("\n")
            for (let lineIndex = 1; lineIndex < lines.length; lineIndex += 1) {
              const parsed: unknown = JSON.parse(lines[lineIndex] ?? "")
              if (!isRecord(parsed) || parsed.id !== target.id) continue
              if (!isRecord(parsed.message)) break
              const content = parsed.message.content
              if (!Array.isArray(content)) break
              const block = content.find((entry) => isRecord(entry) && entry.type === "text")
              if (!isRecord(block)) break
              block.text = `${String(block.text)} edited to mention ${DRAINS_PATH}`
              lines[lineIndex] = JSON.stringify(parsed)
              break
            }
            writeFileSync(file, `${lines.join("\n")}\n`)
            manager.reloadFromDisk()
          }
          forgetSessionWindow(watchState.ctx)
          await watch(label, "prompt", promptPayload(`reloaded ${KUBERNETES_PROMPT}`), [
            `reloaded ${KUBERNETES_PROMPT}`,
          ])
          break
        }
        default:
          kind satisfies never
      }
    }

    for (const kind of required) expect({ kind, count: executed[kind] > 0 }).toEqual({ kind, count: true })
    expect(executed.context_edit).toBeGreaterThan(0)
    expect(candidateSteps).toBeGreaterThan(0)
  })
})
