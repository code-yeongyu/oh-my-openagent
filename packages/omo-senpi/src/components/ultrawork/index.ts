import { readSessionRole } from "@oh-my-opencode/senpi-task"

import { transformContextText } from "../../extension/context-text-transform"
import type { ComponentContext, OmoSenpiComponent, SenpiExtensionAPI } from "../../extension/types"
import { classifyUltraworkInput, isUltraworkInput, type InputAttribution, type InputSource } from "./classify-input"
import { ULTRAWORK_DIRECTIVES, ultraworkDirectiveFor } from "./directive-variants"
import * as keywordDetector from "./keyword-detector-settings"
import {
  lastNotepadPathIn,
  latestPersistedNotepad,
  NOTEPAD_ENTRY_TYPE,
  NOTEPAD_NOTICE_TYPE,
  notepadNotice,
  toolResultText,
} from "./notepad-recovery"
import { type SessionArming, sharedSessionArming, snapshotSessionArming } from "./session-arming"

export {
  classifyUltraworkInput,
  isUltraworkInput,
  type UltraworkClassification,
  type UltraworkInvocationStage,
  type UltraworkRoute,
  type UltraworkSuppressionReason,
} from "./classify-input"
export {
  armingSnapshot,
  createSessionArming,
  sharedSessionArming,
  type ArmingSnapshot,
  type SessionArming,
} from "./session-arming"

const ULTRAWORK_CUSTOM_TYPE = "omo-ultrawork:directive"

// Re-arm nudge for a session whose transcript already holds the full directive:
// injecting ~17KB again only re-pays tokens for rules the model can already see.
// The reminder must NOT carry the "<ultrawork-mode>" open tag, so it never reads
// as a fresh directive block to the tag-pair guard (or to the model).
const ULTRAWORK_REMINDER =
  "<omo-ultrawork-reminder>ultrawork mode is already armed for this session - the ultrawork directive above remains binding; re-read it and continue.</omo-ultrawork-reminder>"

interface SenpiInputEvent {
  type: "input"
  text: string
  source: InputSource
  attribution?: InputAttribution
  streamingBehavior?: "steer" | "followUp"
}

type SenpiInputEventResult = { action: "continue" } | { action: "transform"; text: string }

// The structural slice of senpi's ExtensionContext the arming ledger reads. Every
// event handler receives the live ExtensionContext, so the session id is available
// on input events directly and on the session lifecycle events that feed the tracker.
interface SessionEventContext {
  readonly model?: { readonly id?: unknown }
  readonly sessionManager?: {
    getSessionId(): string
  }
}

export function createUltraworkComponent(
  arming: SessionArming = sharedSessionArming(),
  loadSettings: keywordDetector.LoadKeywordDetectorSettings = keywordDetector.loadKeywordDetectorSettings,
): OmoSenpiComponent {
  // A config edit reloads the extension (config-watch), which builds a fresh component, so one read per cwd is current.
  const settingsByCwd = new Map<string, ReturnType<keywordDetector.LoadKeywordDetectorSettings>>()
  const cachedSettings: keywordDetector.LoadKeywordDetectorSettings = (cwd) => {
    if (!settingsByCwd.has(cwd)) settingsByCwd.set(cwd, loadSettings(cwd))
    return settingsByCwd.get(cwd)
  }
  const notepadBySession = new Map<string, string>()
  return {
    name: "ultrawork",
    register(pi: SenpiExtensionAPI, ctx: ComponentContext): void {
      pi.on("tool_result", (payload: unknown, eventCtx: unknown) => {
        const path = lastNotepadPathIn(toolResultText(payload))
        const sessionId = sessionIdFromEventCtx(eventCtx) ?? arming.currentSessionId()
        if (path === undefined || sessionId === undefined || notepadBySession.get(sessionId) === path) return
        notepadBySession.set(sessionId, path)
        pi.appendEntry?.(NOTEPAD_ENTRY_TYPE, { version: 1, path })
      })
      pi.on("input", (payload: unknown, eventCtx: unknown): SenpiInputEventResult =>
        handleInput(pi, payload, ctx, arming, eventCtx, cachedSettings),
      )
      // Input is transformed before a queued message drains. Select again at the
      // receiving boundary so a model switch or fallback cannot deliver its old policy.
      pi.on("context", (payload: unknown, eventCtx: unknown) => {
        if (keywordDetector.isUltraworkFlagDisabled(ctx)) return
        if (
          typeof payload !== "object" ||
          payload === null ||
          !("messages" in payload) ||
          !Array.isArray(payload.messages)
        )
          return
        const directive = ultraworkDirectiveFor(modelIdFromContext(eventCtx))
        let selected = false
        const messages = payload.messages.map((message: unknown) => {
          if (typeof message !== "object" || message === null || !("content" in message)) return message
          const selectText = (text: string): string => {
            const content = selectDirectiveText(text, directive)
            if (content !== undefined) selected = true
            return content ?? text
          }
          if (typeof message.content === "string") return transformContextText({ ...message }, selectText)
          const content = Array.isArray(message.content)
            ? message.content.map((block: unknown) => {
                if (
                  typeof block !== "object" ||
                  block === null ||
                  !("type" in block) ||
                  block.type !== "text" ||
                  !("text" in block) ||
                  typeof block.text !== "string"
                )
                  return block
                return { ...block, text: selectText(block.text) }
              })
            : message.content
          return { ...message, content }
        })
        if (!selected) return
        arming.markArmed(sessionIdFromEventCtx(eventCtx) ?? arming.currentSessionId())
        return { messages }
      })
      pi.on("session_start", (_payload: unknown, eventCtx: unknown) => {
        arming.trackSession(sessionIdFromEventCtx(eventCtx))
      })
      pi.on("session_before_switch", (_payload: unknown, eventCtx: unknown) => {
        arming.trackSession(sessionIdFromEventCtx(eventCtx))
      })
      pi.on("session_compact", async (payload: unknown, eventCtx: unknown) => {
        // A REJECTED compaction leaves the transcript (and the directive) intact;
        // re-arming there would re-inject ~17KB the session still holds.
        if (isRejectedCompaction(payload)) return
        const sessionId = sessionIdFromEventCtx(eventCtx)
        arming.rearmOnCompact(sessionId)
        if (keywordDetector.isUltraworkFlagDisabled(ctx)) return
        const path =
          (sessionId === undefined ? undefined : notepadBySession.get(sessionId)) ??
          (await latestPersistedNotepad(eventCtx))
        if (path === undefined) return
        if (sessionId !== undefined) notepadBySession.set(sessionId, path)
        pi.sendMessage({ customType: NOTEPAD_NOTICE_TYPE, content: notepadNotice(path), display: false })
      })
    },
  }
}

function handleInput(
  pi: SenpiExtensionAPI,
  payload: unknown,
  ctx: ComponentContext,
  arming: SessionArming,
  eventCtx: unknown,
  loadSettings: keywordDetector.LoadKeywordDetectorSettings,
): SenpiInputEventResult {
  if (keywordDetector.isUltraworkFlagDisabled(ctx)) {
    return { action: "continue" }
  }

  if (!isSenpiInputEvent(payload)) {
    return { action: "continue" }
  }

  if (payload.source === "extension" || payload.attribution === "agent") {
    return { action: "continue" }
  }

  if (
    !isUltraworkInput(payload.text) ||
    keywordDetector.isUltraworkKeywordDisabled(loadSettings(pi.cwd ?? process.cwd()))
  ) {
    return { action: "continue" }
  }

  // The input event's own ctx names the live session; the lifecycle tracker covers
  // hosts that only expose the id on session events.
  const sessionId = sessionIdFromEventCtx(eventCtx) ?? arming.currentSessionId()
  const directive = ultraworkDirectiveFor(modelIdFromContext(eventCtx))
  const classification = classifyUltraworkInput(
    { ...payload, sessionRole: readSessionRole(pi) },
    snapshotSessionArming(arming, sessionId),
  )

  // A pasted transcript (or an earlier injection) already carries the directive
  // block; injecting again would duplicate the same ~17KB of rules in one turn.
  // Require the matched tag PAIR: merely mentioning "<ultrawork-mode>" in a
  // question must not silently disarm a legitimate trigger. The paste still counts
  // as arming: the session's context now holds the full directive, so the next
  // plain trigger only needs the reminder.
  if (classification.route === "embedded_directive") {
    arming.markArmed(sessionId)
    return { action: "continue" }
  }

  // `/skill:ultrawork` expansion already inlines the full SKILL.md, whose body
  // IS the directive block, so arming again would duplicate it in one turn. The
  // expansion still counts as arming for the same reason a pasted block does.
  if (classification.route === "skill_expansion") {
    arming.markArmed(sessionId)
    return { action: "continue" }
  }

  if (!classification.effective) {
    return { action: "continue" }
  }

  // Any defined streamingBehavior means senpi will QUEUE this prompt instead of
  // sending it now, which changes how the directive has to travel.
  const isQueued = payload.streamingBehavior !== undefined
  return armUltrawork(pi, payload.text, isQueued, arming, sessionId, directive)
}

/**
 * Arm ultrawork mode.
 *
 * Idle prompts get the directive as a hidden custom message: senpi converts custom
 * messages into `role: "user"` context (core/messages.ts `convertToLlm`) so the model
 * still receives every rule, while `display: false` keeps the TUI from rendering ~17KB
 * of directive above what the user actually typed (interactive-mode renders
 * `case "custom"` only when `message.display`). `sendCustomMessage` appends
 * synchronously on that path, so the directive lands ahead of the user message this
 * very `input` event is still gating. The typed text stays byte-identical, so senpi's
 * native `/skill:` expansion cannot be disturbed by this hook.
 *
 * A QUEUED prompt cannot use that route. Senpi drains its steering and follow-up
 * queues one message at a time by default (`PendingMessageQueue` in agent.ts, and
 * `getFollowUpMode()` defaulting to "one-at-a-time") and runs an assistant turn per
 * drained message, so a separate hidden message would be answered on its own turn
 * before the user's actual ask arrived. Keep the pair atomic by carrying the directive
 * inside that one queued message instead. Appending rather than prepending is what
 * preserves `/skill:` expansion, which only fires while the text still STARTS with the
 * command.
 */
function armUltrawork(
  pi: SenpiExtensionAPI,
  text: string,
  isQueued: boolean,
  arming: SessionArming,
  sessionId: string | undefined,
  directive: string,
): SenpiInputEventResult {
  // An armed session's transcript already holds the full directive; the short
  // reminder re-points the model at that block without re-paying ~17KB per trigger.
  const content = arming.isArmed(sessionId) ? ULTRAWORK_REMINDER : directive
  arming.markArmed(sessionId)

  if (isQueued) {
    return { action: "transform", text: `${text}\n${content}` }
  }

  pi.sendMessage({
    customType: ULTRAWORK_CUSTOM_TYPE,
    content,
    display: false,
  })

  return { action: "continue" }
}

function isSessionEventContext(value: unknown): value is SessionEventContext {
  return typeof value === "object" && value !== null
}

function modelIdFromContext(value: unknown): string | undefined {
  if (!isSessionEventContext(value)) return undefined
  return typeof value.model?.id === "string" ? value.model.id : undefined
}

function selectDirectiveText(text: string, directive: string): string | undefined {
  // Match only the canonical full body of a variant (native skill expansion inlines the
  // default one), preserving arbitrary prose around it.
  const selected = directive.trimEnd()
  let result = text
  let matched = false
  for (const candidate of Object.values(ULTRAWORK_DIRECTIVES)) {
    if (result.includes(candidate.trimEnd())) {
      matched = true
      result = result.replaceAll(candidate.trimEnd(), () => selected)
    }
  }
  return matched ? result : undefined
}

function sessionIdFromEventCtx(value: unknown): string | undefined {
  if (!isSessionEventContext(value)) {
    return undefined
  }
  const sessionManager = value.sessionManager
  if (sessionManager === undefined || typeof sessionManager.getSessionId !== "function") {
    return undefined
  }
  const sessionId = sessionManager.getSessionId()
  return typeof sessionId === "string" && sessionId.length > 0 ? sessionId : undefined
}

function isRejectedCompaction(payload: unknown): boolean {
  return typeof payload === "object" && payload !== null && "accepted" in payload && payload.accepted === false
}

function isSenpiInputEvent(value: unknown): value is SenpiInputEvent {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false
  }

  const candidate = value as Record<string, unknown>
  if (candidate["type"] !== "input") {
    return false
  }

  if (typeof candidate["text"] !== "string" || candidate["text"].length === 0) {
    return false
  }

  return candidate["source"] === "interactive" || candidate["source"] === "rpc" || candidate["source"] === "extension"
}
