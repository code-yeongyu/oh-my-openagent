import type { SkillInvocationState } from "@oh-my-opencode/senpi-task"

import type { SenpiExtensionAPI } from "../../extension/types"
import {
  AGENT_MANUFACTURABLE_INPUT_SOURCE,
  asInputEvent,
  asToolResultEvent,
  expandedSkillBlockNames,
  extractSessionId,
  isOwnWordsPlanRequest,
  persistedMessages,
  planArtifactPathsTouched,
  REPLAY_TRUSTED_INPUT_SOURCES,
  SKILL_COMMAND_PREFIX,
  skillNameFromPath,
  stripInjectedBlocks,
  toolCalls,
  type ToolResultEvent,
  USER_REQUEST_PATTERNS,
  userText,
  writtenFilesFromDetails,
} from "./skill-invocation-events"
import {
  depositSessionHandoff,
  discardSessionHandoff,
  type PlanTouch,
  shutdownKeepsSession,
  takeSessionHandoff,
} from "./skill-invocation-handoff"

// Session-scoped state feeding the senpi-task invocation gate for plan-gated agents (plan-consultant/plan-reviewer).
// Three observation channels, deliberately separated because they carry different trust levels:
// - invoked: a `read` tool result on skills/<name>/SKILL.md or an expanded `<skill name="...">`
//   block; feeds only the forbids check (ulw-execute), never the requires check.
// - user-requested: raw USER input requesting the skill AFTER stripping injected
//   <ultrawork-mode>/<system-reminder> blocks, so a directive that merely references ulw-plan
//   cannot arm the gate. Two sub-channels, both user-input only: the explicit skill token
//   (`ulw-plan`/`ulw plan`, or an expanded skill block naming it), and an own-words request for a
//   plan before coding - the clause the ulw-plan SKILL.md contract promises in both editions and
//   which previously had no implementation, denying plan-consultant/plan-reviewer to users who simply asked for a
//   plan. Input whose `source` is "extension" is programmatically injected by an extension and is
//   therefore agent-manufacturable, so it never feeds this channel.
// - plan artifact: a successful read/write/edit on a .omo/plans/*.md path at ANY root (worktrees
//   and external checkouts included), an apply_patch whose patch body touches one, or a replayed
//   eval result whose details.writtenFiles.files touches one. Touches are counted per normalized path
//   (backslashes become forward slashes; roots stay distinct) with a monotonic per-tracker sequence
//   for recency, feeding planArtifactReferences.
// load_skills on a task spawn arms the CHILD only and is deliberately not a parent-session record.

export type SkillInvocationTracker = {
  readonly stateFor: (sessionId: string) => SkillInvocationState
}

type Snapshot = {
  readonly invoked: readonly string[]
  readonly requested: readonly string[]
  readonly planTouches: readonly (readonly [string, PlanTouch])[]
}

export function createSkillInvocationTracker(pi: SenpiExtensionAPI): SkillInvocationTracker {
  const invokedBySession = new Map<string, Set<string>>()
  const requestedBySession = new Map<string, Set<string>>()
  const planTouchesBySession = new Map<string, Map<string, PlanTouch>>()
  const adoptedSessions = new Set<string>()
  let planTouchSequence = 0

  const record = (target: Map<string, Set<string>>, sessionId: string | undefined, skill: string | undefined): void => {
    if (sessionId === undefined || skill === undefined || skill.length === 0) return
    const existing = target.get(sessionId)
    if (existing !== undefined) {
      existing.add(skill)
      return
    }
    target.set(sessionId, new Set([skill]))
  }

  // Adopt the session's handoff once per session per generation, before this generation records
  // anything for it, so the rebuilt tracker starts from what the retired one observed.
  const adoptHandoff = (sessionId: string | undefined): void => {
    if (sessionId === undefined || adoptedSessions.has(sessionId)) return
    adoptedSessions.add(sessionId)
    const handoff = takeSessionHandoff(sessionId)
    if (handoff === undefined) return
    for (const skill of handoff.invoked) record(invokedBySession, sessionId, skill)
    for (const skill of handoff.requested) record(requestedBySession, sessionId, skill)
    if (handoff.planTouches.length > 0) {
      const touches = planTouchesBySession.get(sessionId) ?? new Map<string, PlanTouch>()
      for (const [path, touch] of handoff.planTouches) if (!touches.has(path)) touches.set(path, { ...touch })
      planTouchesBySession.set(sessionId, touches)
    }
    planTouchSequence = Math.max(planTouchSequence, handoff.planTouchSequence)
  }

  const depositHandoff = (sessionId: string): void => {
    depositSessionHandoff(sessionId, {
      invoked: [...(invokedBySession.get(sessionId) ?? [])],
      requested: [...(requestedBySession.get(sessionId) ?? [])],
      planTouches: [...(planTouchesBySession.get(sessionId) ?? [])].map(
        ([path, touch]) => [path, { ...touch }] as const,
      ),
      planTouchSequence,
    })
  }

  const observeToolResult = (event: ToolResultEvent, sessionId: string | undefined): void => {
    if (event.isError) return
    if (event.toolName === "read") record(invokedBySession, sessionId, skillNameFromPath(event.path))
    if (sessionId === undefined) return
    const touched = planArtifactPathsTouched(event)
    if (touched.length === 0) return
    let touches = planTouchesBySession.get(sessionId)
    if (touches === undefined) {
      touches = new Map()
      planTouchesBySession.set(sessionId, touches)
    }
    for (const path of touched) {
      planTouchSequence += 1
      const prior = touches.get(path)
      touches.set(path, { count: (prior?.count ?? 0) + 1, lastTouchedAt: planTouchSequence })
    }
  }

  const observeUserInput = (text: string, sessionId: string | undefined): void => {
    if (text.startsWith(SKILL_COMMAND_PREFIX)) {
      // Mirror senpi's parse (see the ultrawork component): the skill name runs to the first space.
      const spaceIndex = text.indexOf(" ")
      const skill = (
        spaceIndex === -1
          ? text.slice(SKILL_COMMAND_PREFIX.length)
          : text.slice(SKILL_COMMAND_PREFIX.length, spaceIndex)
      ).trim()
      record(invokedBySession, sessionId, skill)
      record(requestedBySession, sessionId, skill)
      return
    }
    // The expanded form of that same command: the user picked the skill, so it counts as both an
    // invocation (forbids channel) and a request (requires channel), keyed on the name attribute.
    for (const skill of expandedSkillBlockNames(text)) {
      record(invokedBySession, sessionId, skill)
      record(requestedBySession, sessionId, skill)
    }
    const visible = stripInjectedBlocks(text)
    for (const [skill, pattern] of Object.entries(USER_REQUEST_PATTERNS)) {
      if (pattern.test(visible)) record(requestedBySession, sessionId, skill)
    }
    if (isOwnWordsPlanRequest(visible)) record(requestedBySession, sessionId, "ulw-plan")
  }

  const forget = (sessionId: string): void => {
    invokedBySession.delete(sessionId)
    requestedBySession.delete(sessionId)
    planTouchesBySession.delete(sessionId)
  }

  const snapshot = (sessionId: string): Snapshot => ({
    invoked: [...(invokedBySession.get(sessionId) ?? [])],
    requested: [...(requestedBySession.get(sessionId) ?? [])],
    planTouches: [...(planTouchesBySession.get(sessionId) ?? [])].map(([path, touch]) => [path, { ...touch }] as const),
  })

  const restore = (sessionId: string, kept: Snapshot): void => {
    for (const skill of kept.invoked) record(invokedBySession, sessionId, skill)
    for (const skill of kept.requested) record(requestedBySession, sessionId, skill)
    if (kept.planTouches.length === 0) return
    const touches = planTouchesBySession.get(sessionId) ?? new Map<string, PlanTouch>()
    for (const [path, touch] of kept.planTouches) if (!touches.has(path)) touches.set(path, touch)
    planTouchesBySession.set(sessionId, touches)
  }

  pi.on("tool_result", (payload, eventCtx) => {
    const event = asToolResultEvent(payload)
    if (event === undefined) return
    const sessionId = extractSessionId(eventCtx)
    adoptHandoff(sessionId)
    observeToolResult(event, sessionId)
  })

  pi.on("input", (payload, eventCtx) => {
    const event = asInputEvent(payload)
    if (event === undefined) return
    // Extension-injected text is code the model can drive; it must never arm a gate that exists to
    // prove a HUMAN asked. An absent source means a plain host that only delivers user input.
    if (event.source === AGENT_MANUFACTURABLE_INPUT_SOURCE) return
    const sessionId = extractSessionId(eventCtx)
    adoptHandoff(sessionId)
    observeUserInput(event.text, sessionId)
  })

  // A restarted or restored session has no live events for its past turns, so its own transcript is
  // replayed through the same observers. Tool results replay from any engine. A user entry replays
  // only when the engine recorded a trusted `inputSource` on the entry: an entry with no source cannot
  // be told apart from injected input, so it never arms the user-request channel.
  pi.on("session_start", async (_payload, eventCtx) => {
    const sessionId = extractSessionId(eventCtx)
    if (sessionId === undefined) return
    // A host that cannot read the branch has nothing to replay; keep the live state rather than wipe it.
    const persisted = await persistedMessages(eventCtx)
    if (persisted === undefined) return
    // Same-process transitions hand state over (adoptHandoff); on an engine that records no input
    // source, that handoff can hold a typed request the transcript cannot prove. Keep it: snapshot the
    // live state, rebuild from the transcript, then union the snapshot back (touch counts from the
    // transcript win, since every live touch is also persisted).
    adoptHandoff(sessionId)
    const kept = snapshot(sessionId)
    forget(sessionId)
    const calls = new Map<string, { readonly name: string; readonly args: unknown }>()
    for (const { message, inputSource } of persisted) {
      const role = message["role"]
      if (role === "user") {
        if (typeof inputSource !== "string" || !REPLAY_TRUSTED_INPUT_SOURCES.has(inputSource)) continue
        observeUserInput(userText(message["content"]), sessionId)
      } else if (role === "assistant") {
        for (const call of toolCalls(message["content"])) calls.set(call.id, call)
      } else if (role === "toolResult") {
        const callId = message["toolCallId"]
        const call = typeof callId === "string" ? calls.get(callId) : undefined
        if (call === undefined) continue
        const event = asToolResultEvent({
          type: "tool_result",
          toolName: call.name,
          input: call.args,
          isError: message["isError"],
        })
        if (event === undefined) continue
        observeToolResult({ ...event, writtenFiles: writtenFilesFromDetails(message["details"]) }, sessionId)
      }
    }
    restore(sessionId, kept)
  })

  pi.on("session_shutdown", (payload, eventCtx) => {
    const sessionId = extractSessionId(eventCtx)
    if (sessionId === undefined) return
    if (shutdownKeepsSession(payload)) depositHandoff(sessionId)
    else discardSessionHandoff(sessionId)
    forget(sessionId)
    adoptedSessions.delete(sessionId)
  })

  return {
    stateFor: (sessionId) => {
      adoptHandoff(sessionId)
      return {
        hasInvoked: (skill) => invokedBySession.get(sessionId)?.has(skill) ?? false,
        hasUserRequested: (skill) => requestedBySession.get(sessionId)?.has(skill) ?? false,
        hasPlanArtifact: () => (planTouchesBySession.get(sessionId)?.size ?? 0) > 0,
        planArtifactReferences: () => {
          const touches = planTouchesBySession.get(sessionId)
          if (touches === undefined) return []
          return [...touches.entries()]
            .map(([path, touch]) => ({ path, count: touch.count, lastTouchedAt: touch.lastTouchedAt }))
            .sort((a, b) => b.count - a.count || b.lastTouchedAt - a.lastTouchedAt)
        },
      }
    },
  }
}
