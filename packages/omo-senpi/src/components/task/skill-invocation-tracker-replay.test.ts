import { describe, expect, test } from "bun:test"

import { evaluateInvocationGuard } from "@oh-my-opencode/senpi-task"

import { FakeExtensionAPI } from "../../../test-support/fake-extension-api"
import { createSkillInvocationTracker } from "./skill-invocation-tracker"

type Entry = { readonly type: string; readonly inputSource?: unknown; readonly message?: Record<string, unknown> }

function resumedCtx(sessionId: string, branch: readonly Entry[]) {
  return {
    sessionManager: { getSessionId: () => sessionId, getBranch: async () => branch, getEntries: async () => branch },
  }
}

function compactedCtx(sessionId: string, fullBranch: readonly Entry[], strayEntries: readonly Entry[] = []) {
  return {
    sessionManager: {
      getSessionId: () => sessionId,
      getFullBranch: async () => fullBranch,
      getBranch: async () => fullBranch.slice(fullBranch.findLastIndex((entry) => entry.type === "compaction") + 1),
      getEntries: async () => [...strayEntries, ...fullBranch],
    },
  }
}

function compaction(): Entry {
  return { type: "compaction" }
}

function user(text: string, inputSource?: unknown): Entry {
  return {
    type: "message",
    ...(inputSource === undefined ? {} : { inputSource }),
    message: { role: "user", content: [{ type: "text", text }], timestamp: 1 },
  }
}

function toolCall(id: string, name: string, args: Record<string, unknown>): Entry {
  return {
    type: "message",
    message: { role: "assistant", content: [{ type: "toolCall", id, name, arguments: args }], timestamp: 1 },
  }
}

function toolResult(id: string, name: string, isError = false, details?: Record<string, unknown>): Entry {
  const message: Record<string, unknown> = {
    role: "toolResult",
    toolCallId: id,
    toolName: name,
    content: [],
    isError,
    timestamp: 1,
  }
  if (details !== undefined) message["details"] = details
  return { type: "message", message }
}

async function replay(sessionId: string, ctx: unknown) {
  const pi = new FakeExtensionAPI()
  const tracker = createSkillInvocationTracker(pi)
  await pi.dispatch("session_start", { type: "session_start", reason: "resume" }, ctx)
  return tracker.stateFor(sessionId)
}

const PLAN = "/repo/.omo/plans/feature.md"

describe("createSkillInvocationTracker - replay on session_start (omo#10378 2b)", () => {
  test("#given a resumed session whose typed input asked for ulw-plan and touched a plan #when session_start fires #then the gate is armed again", async () => {
    // given
    const pi = new FakeExtensionAPI()
    const tracker = createSkillInvocationTracker(pi)
    const branch = [
      user('<skill name="ulw-plan" location="/s/ulw-plan/SKILL.md">body</skill>\n\nplan the login fix', "interactive"),
      toolCall("c1", "write", { path: PLAN, content: "# plan" }),
      toolResult("c1", "write"),
    ]

    // when
    await pi.dispatch("session_start", { type: "session_start", reason: "resume" }, resumedCtx("sess-r", branch))

    // then
    const state = tracker.stateFor("sess-r")
    expect(state.hasUserRequested("ulw-plan")).toBe(true)
    expect(state.hasInvoked("ulw-plan")).toBe(true)
    expect(state.hasPlanArtifact()).toBe(true)
    expect(state.planArtifactReferences().map((ref) => ref.path)).toEqual([PLAN])
  })

  test("#given rpc and own-words requests #when replayed #then both count like the live input event", async () => {
    // given / when
    const state = await replay("sess-o", resumedCtx("sess-o", [user("make a plan before coding", "rpc")]))

    // then
    expect(state.hasUserRequested("ulw-plan")).toBe(true)
  })

  test("#given an extension-injected request #when replayed #then it never arms the user-request channel", async () => {
    // given / when
    const state = await replay(
      "sess-x",
      resumedCtx("sess-x", [user("/skill:ulw-plan please run ulw-plan", "extension")]),
    )

    // then
    expect(state.hasUserRequested("ulw-plan")).toBe(false)
    expect(state.hasInvoked("ulw-plan")).toBe(false)
  })

  test("#given forged or unrecognised sources #when replayed #then none of them is trusted", async () => {
    // given
    const pi = new FakeExtensionAPI()
    const tracker = createSkillInvocationTracker(pi)
    const forged = ["typed", "Interactive", "", "user", 1, true, { source: "interactive" }]

    // when
    for (const [index, source] of forged.entries()) {
      await pi.dispatch(
        "session_start",
        { type: "session_start", reason: "resume" },
        resumedCtx(`sess-forged-${index}`, [user("/skill:ulw-plan please run ulw-plan", source)]),
      )
    }

    // then
    for (const index of forged.keys())
      expect(tracker.stateFor(`sess-forged-${index}`).hasUserRequested("ulw-plan")).toBe(false)
  })

  test("#given a source written on the message instead of the entry #when replayed #then it is not trusted", async () => {
    // given
    const onMessage: Entry = {
      type: "message",
      message: {
        role: "user",
        content: [{ type: "text", text: "ulw-plan this" }],
        timestamp: 1,
        inputSource: "interactive",
      },
    }

    // when
    const state = await replay("sess-msg", resumedCtx("sess-msg", [onMessage]))

    // then
    expect(state.hasUserRequested("ulw-plan")).toBe(false)
  })

  test("#given a user entry written without a source #when replayed #then it never arms the user-request channel", async () => {
    // given / when
    const state = await replay("sess-legacy", resumedCtx("sess-legacy", [user("ulw-plan this please")]))

    // then
    expect(state.hasUserRequested("ulw-plan")).toBe(false)
  })

  test("#given an unsourced session with a skill read and an apply_patch plan touch #when replayed #then the tool-result channels still rebuild", async () => {
    // given
    const branch = [
      user("old engine input"),
      toolCall("r1", "read", { path: "/repo/plugin/skills/ulw-execute/SKILL.md" }),
      toolResult("r1", "read"),
      toolCall("p1", "apply_patch", { input: "*** Update File: .omo/plans/a.md\n@@\n-x\n+y" }),
      toolResult("p1", "apply_patch"),
    ]

    // when
    const state = await replay("sess-t", resumedCtx("sess-t", branch))

    // then
    expect(state.hasInvoked("ulw-execute")).toBe(true)
    expect(state.planArtifactReferences().map((ref) => ref.path)).toEqual([".omo/plans/a.md"])
  })

  test("#given a failed plan write and a result with no matching call #when replayed #then neither counts", async () => {
    // given
    const branch = [
      toolCall("w1", "write", { path: PLAN }),
      toolResult("w1", "write", true),
      toolResult("orphan", "write"),
    ]

    // when
    const state = await replay("sess-f", resumedCtx("sess-f", branch))

    // then
    expect(state.hasPlanArtifact()).toBe(false)
  })

  test("#given a host whose session manager cannot read the branch #when session_start fires #then live state is kept, not wiped", async () => {
    // given
    const pi = new FakeExtensionAPI()
    const tracker = createSkillInvocationTracker(pi)
    const liveCtx = { sessionManager: { getSessionId: () => "sess-live" } }
    await pi.dispatch("input", { type: "input", text: "please ulw-plan this", source: "interactive" }, liveCtx)

    // when
    await pi.dispatch("session_start", { type: "session_start", reason: "reload" }, liveCtx)

    // then
    expect(tracker.stateFor("sess-live").hasUserRequested("ulw-plan")).toBe(true)
  })

  test("#given a reload handoff holding a typed request #when the rebuilt tracker replays an unsourced transcript #then the handed-off request is kept", async () => {
    // given
    const live = new FakeExtensionAPI()
    createSkillInvocationTracker(live)
    const liveCtx = { sessionManager: { getSessionId: () => "sess-handoff" } }
    await live.dispatch("input", { type: "input", text: "please ulw-plan this", source: "interactive" }, liveCtx)
    await live.dispatch("session_shutdown", { type: "session_shutdown", reason: "reload" }, liveCtx)
    const rebuilt = new FakeExtensionAPI()
    const tracker = createSkillInvocationTracker(rebuilt)

    // when
    await rebuilt.dispatch(
      "session_start",
      { type: "session_start", reason: "reload" },
      resumedCtx("sess-handoff", [
        user("please ulw-plan this"),
        toolCall("w9", "write", { path: PLAN }),
        toolResult("w9", "write"),
      ]),
    )

    // then
    const state = tracker.stateFor("sess-handoff")
    expect(state.hasUserRequested("ulw-plan")).toBe(true)
    expect(state.planArtifactReferences().map((ref) => ref.count)).toEqual([1])
  })

  test("#given session_start fires twice for one session #when replayed #then touch counts do not double", async () => {
    // given
    const pi = new FakeExtensionAPI()
    const tracker = createSkillInvocationTracker(pi)
    const ctx = resumedCtx("sess-2", [toolCall("e1", "edit", { path: PLAN }), toolResult("e1", "edit")])

    // when
    await pi.dispatch("session_start", { type: "session_start", reason: "resume" }, ctx)
    await pi.dispatch("session_start", { type: "session_start", reason: "reload" }, ctx)

    // then
    expect(
      tracker
        .stateFor("sess-2")
        .planArtifactReferences()
        .map((ref) => ref.count),
    ).toEqual([1])
  })

  test("#given a compacted session with a pre-compaction ulw-plan request and plan write #when reopened #then plan-consultant and plan-reviewer are allowed", async () => {
    // given
    const fullBranch = [
      user("ulw-plan the login refactor", "interactive"),
      toolCall("w1", "write", { path: PLAN, content: "# plan" }),
      toolResult("w1", "write"),
      compaction(),
      user("continue reviewing the plan", "interactive"),
    ]

    // when
    const state = await replay("sess-compact-allow", compactedCtx("sess-compact-allow", fullBranch))

    // then
    expect(evaluateInvocationGuard("plan-consultant", state)).toEqual({ kind: "allow" })
    expect(evaluateInvocationGuard("plan-reviewer", state)).toEqual({ kind: "allow" })
  })

  test("#given a compacted session with a pre-compaction ulw-execute read #when reopened #then plan-consultant and plan-reviewer stay refused", async () => {
    // given
    const fullBranch = [
      user("ulw-plan the login refactor", "interactive"),
      toolCall("w1", "write", { path: PLAN, content: "# plan" }),
      toolResult("w1", "write"),
      toolCall("r1", "read", { path: "/repo/plugin/skills/ulw-execute/SKILL.md" }),
      toolResult("r1", "read"),
      compaction(),
      user("ulw-plan follow-up", "interactive"),
      toolCall("e1", "edit", { path: PLAN }),
      toolResult("e1", "edit"),
    ]

    // when
    const state = await replay("sess-compact-exec", compactedCtx("sess-compact-exec", fullBranch))

    // then
    expect(state.hasInvoked("ulw-execute")).toBe(true)
    expect(evaluateInvocationGuard("plan-consultant", state).kind).toBe("deny")
    expect(evaluateInvocationGuard("plan-reviewer", state).kind).toBe("deny")
  })

  test("#given a compacted session with no ulw-plan request on the active branch #when reopened #then plan review stays refused and navigated-away entries never leak", async () => {
    // given
    const activeBranch = [
      user("fix the login bug", "interactive"),
      toolCall("w1", "write", { path: PLAN, content: "# plan" }),
      toolResult("w1", "write"),
      compaction(),
      user("keep going", "interactive"),
    ]
    const navigatedAway = [user("ulw-plan something else", "interactive")]

    // when
    const state = await replay("sess-compact-none", compactedCtx("sess-compact-none", activeBranch, navigatedAway))
    const entriesOnly = await replay("sess-entries-only", {
      sessionManager: { getSessionId: () => "sess-entries-only", getEntries: async () => navigatedAway },
    })

    // then
    expect(evaluateInvocationGuard("plan-consultant", state).kind).toBe("deny")
    expect(evaluateInvocationGuard("plan-reviewer", state).kind).toBe("deny")
    expect(entriesOnly.hasUserRequested("ulw-plan")).toBe(false)
  })

  test("#given an eval tool result whose details.writtenFiles touches a plan #when reopened #then the plan artifact survives while errored eval results do not count", async () => {
    // given
    const evalPlan = ".omo/plans/from-eval.md"
    const branch = [
      user("ulw-plan via eval", "interactive"),
      toolCall("ev1", "eval", { language: "js", code: "write('.omo/plans/from-eval.md', '# plan')" }),
      toolResult("ev1", "eval", false, {
        writtenFiles: { files: ["src/index.ts", evalPlan, evalPlan], total: 2, hooked: 2 },
      }),
      toolCall("ev2", "eval", { language: "js", code: "write('.omo/plans/failed.md', '# bad')" }),
      toolResult("ev2", "eval", true, { writtenFiles: { files: [".omo/plans/failed.md"], total: 1, hooked: 1 } }),
    ]

    // when
    const state = await replay("sess-eval", compactedCtx("sess-eval", branch))

    // then
    expect(state.hasPlanArtifact()).toBe(true)
    expect(state.planArtifactReferences().map((ref) => [ref.path, ref.count])).toEqual([[evalPlan, 1]])
    expect(evaluateInvocationGuard("plan-consultant", state)).toEqual({ kind: "allow" })
    expect(evaluateInvocationGuard("plan-reviewer", state)).toEqual({ kind: "allow" })
  })

  test("#given a live eval cell that reports its nested plan write #when both tool results arrive #then the plan touch counts once, live and after a replay", async () => {
    // given
    const pi = new FakeExtensionAPI()
    const tracker = createSkillInvocationTracker(pi)
    const details = { writtenFiles: { files: [PLAN], total: 1, hooked: 1 } }
    const ctx = resumedCtx("sess-live-eval", [
      toolCall("ev1", "eval", { language: "js", code: "write(plan, '# plan')" }),
      toolResult("ev1", "eval", false, details),
    ])
    const counts = () =>
      tracker
        .stateFor("sess-live-eval")
        .planArtifactReferences()
        .map((ref) => [ref.path, ref.count])

    // when
    await pi.dispatch("tool_result", { type: "tool_result", toolName: "write", input: { path: PLAN } }, ctx)
    await pi.dispatch("tool_result", { type: "tool_result", toolName: "eval", input: {}, details }, ctx)
    const live = counts()
    await pi.dispatch("session_start", { type: "session_start", reason: "reload" }, ctx)

    // then
    expect(live).toEqual([[PLAN, 1]])
    expect(counts()).toEqual([[PLAN, 1]])
  })
})
