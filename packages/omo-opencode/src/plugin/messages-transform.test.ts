import { afterEach, describe, it, expect } from "bun:test"

import { createMessagesTransformHandler } from "./messages-transform"
import { createAnsiStripperHook } from "../hooks/ansi-stripper"
import { createCategorySkillReminderHook } from "../hooks/category-skill-reminder"
import { createToolPairValidatorHook } from "../hooks/tool-pair-validator/hook"
import { _resetForTesting, updateSessionAgent } from "../features/claude-code-session-state"
import { OMO_INTERNAL_INITIATOR_MARKER } from "../shared/internal-initiator-marker"
import type { CreatedHooks } from "../create-hooks"

type TestPart = {
  type: string
  id?: string
  sessionID?: string
  messageID?: string
  callID?: string
  tool?: string
  state?: {
    status?: string
    input?: Record<string, unknown>
    output?: string
    error?: string
    time?: { start: number; end?: number }
  }
  tool_use_id?: string
  content?: string
  text?: string
  synthetic?: boolean
  metadata?: { compaction_continue?: boolean; providerExecuted?: boolean }
}

type TestMessage = {
  info: {
    role: "assistant" | "user"
    id?: string
    sessionID?: string
    agent?: string
    model?: { providerID: string; modelID: string }
    system?: string
    tools?: Record<string, boolean>
    providerID?: string
    modelID?: string
  }
  parts: TestPart[]
}

type TransformHook = (input: Record<string, never>, output: { messages: TestMessage[] }) => Promise<void>

function makeHook<K extends keyof CreatedHooks>(handler: TransformHook): NonNullable<CreatedHooks[K]> {
  return {
    "experimental.chat.messages.transform": handler as never,
  } as NonNullable<CreatedHooks[K]>
}

function makeHooks(overrides: {
  btw?: TransformHook
  contextInjector?: TransformHook
  teamModeStatus?: TransformHook
  teamMailbox?: TransformHook
  thinkingBlock?: TransformHook
  toolPair?: TransformHook
  categorySkill?: TransformHook
  ansiStripper?: TransformHook
}): CreatedHooks {
  return {
    btwSideContextInjector: overrides.btw ? makeHook<"btwSideContextInjector">(overrides.btw) : undefined,
    contextInjectorMessagesTransform: overrides.contextInjector
      ? makeHook<"contextInjectorMessagesTransform">(overrides.contextInjector)
      : undefined,
    teamModeStatusInjector: overrides.teamModeStatus
      ? makeHook<"teamModeStatusInjector">(overrides.teamModeStatus)
      : undefined,
    teamMailboxInjector: overrides.teamMailbox ? makeHook<"teamMailboxInjector">(overrides.teamMailbox) : undefined,
    thinkingBlockValidator: overrides.thinkingBlock
      ? makeHook<"thinkingBlockValidator">(overrides.thinkingBlock)
      : undefined,
    toolPairValidator: overrides.toolPair ? makeHook<"toolPairValidator">(overrides.toolPair) : undefined,
    categorySkillReminder: overrides.categorySkill
      ? makeHook<"categorySkillReminder">(overrides.categorySkill)
      : undefined,
    ansiStripper: overrides.ansiStripper ? makeHook<"ansiStripper">(overrides.ansiStripper) : undefined,
  } as CreatedHooks
}

async function runHandler(hooks: CreatedHooks, messages: TestMessage[]): Promise<void> {
  const handler = createMessagesTransformHandler({ hooks })
  await handler({} as never, { messages: messages as never })
}

afterEach(() => {
  _resetForTesting()
})

describe("createMessagesTransformHandler", () => {
  it("runs all hooks in order when none throw", async () => {
    //#given
    const callOrder: string[] = []
    const hooks = makeHooks({
      contextInjector: async () => {
        callOrder.push("context-injector")
      },
      teamModeStatus: async () => {
        callOrder.push("team-mode-status-injector")
      },
      teamMailbox: async () => {
        callOrder.push("team-mailbox-injector")
      },
      thinkingBlock: async () => {
        callOrder.push("thinking-block-validator")
      },
      toolPair: async () => {
        callOrder.push("tool-pair-validator")
      },
      categorySkill: async () => {
        callOrder.push("category-skill-reminder")
      },
      ansiStripper: async () => {
        callOrder.push("ansi-stripper")
      },
    })

    //#when
    await runHandler(hooks, [])

    //#then
    expect(callOrder).toEqual([
      "context-injector",
      "team-mode-status-injector",
      "team-mailbox-injector",
      "tool-pair-validator",
      "category-skill-reminder",
      "ansi-stripper",
    ])
  })

  it("#given ansi-stripper is registered #when messages transform runs #then escape sequences are removed from tool output", async () => {
    //#given
    const hooks = {
      ...makeHooks({}),
      ansiStripper: createAnsiStripperHook(),
    } as CreatedHooks
    const messages: TestMessage[] = [
      {
        info: { role: "assistant" },
        parts: [
          {
            type: "tool",
            callID: "call_ansi",
            tool: "bash",
            state: {
              status: "completed",
              input: {},
              output: "\x1b[31mred\x1b[0m",
              time: { start: 1, end: 2 },
            },
          },
        ],
      },
    ]

    //#when
    await runHandler(hooks, messages)

    //#then
    expect(messages[0]?.parts[0]?.state?.output).toBe("red")
  })

  it("#given category-skill-reminder is disabled #when messages transform runs #then the user message is unchanged", async () => {
    //#given
    const messages: TestMessage[] = [{ info: { role: "user" }, parts: [{ type: "text", text: "unchanged" }] }]
    const hooks = {
      ...makeHooks({}),
      categorySkillReminder: null,
    } as CreatedHooks

    //#when
    await runHandler(hooks, messages)

    //#then
    expect(messages).toEqual([{ info: { role: "user" }, parts: [{ type: "text", text: "unchanged" }] }])
  })

  it("#given a legacy thinking-block-validator hook #when messages transform runs #then it is not invoked", async () => {
    //#given
    let thinkingBlockRan = false
    let toolPairRan = false
    const hooks = makeHooks({
      thinkingBlock: async () => {
        thinkingBlockRan = true
      },
      toolPair: async () => {
        toolPairRan = true
      },
    })

    //#when
    await runHandler(hooks, [])

    //#then
    expect(thinkingBlockRan).toBe(false)
    expect(toolPairRan).toBe(true)
  })

  it("runs tool-pair-validator even when context-injector throws", async () => {
    //#given
    let toolPairRan = false
    const hooks = makeHooks({
      contextInjector: async () => {
        throw new Error("context-injector boom")
      },
      toolPair: async () => {
        toolPairRan = true
      },
    })

    //#when
    await runHandler(hooks, [])

    //#then
    expect(toolPairRan).toBe(true)
  })

  it("propagates BTW classification failures before the request can continue", async () => {
    //#given
    const hooks = makeHooks({
      btw: async () => {
        throw new Error("Unable to classify session for BTW isolation.")
      },
    })

    //#when
    const transform = runHandler(hooks, [])

    //#then
    await expect(transform).rejects.toThrow("Unable to classify session for BTW isolation.")
  })

  it("runs tool-pair-validator even when thinking-block-validator throws", async () => {
    //#given
    let toolPairRan = false
    const hooks = makeHooks({
      thinkingBlock: async () => {
        throw new Error("thinking-block boom")
      },
      toolPair: async () => {
        toolPairRan = true
      },
    })

    //#when
    await runHandler(hooks, [])

    //#then
    expect(toolPairRan).toBe(true)
  })

  it("repairs orphaned tool calls after upstream hook throws (regression for ses_22bd806)", async () => {
    //#given
    const messages: TestMessage[] = [
      { info: { role: "user" }, parts: [{ type: "text", text: "summary stand-in" }] },
      {
        info: { role: "assistant" },
        parts: [createRunningToolPart("toolu_01SRMQs3DUtVKWoSxC8bxxVA")],
      },
      {
        info: { role: "assistant" },
        parts: [createRunningToolPart("toolu_01Lu5cHvRtEvzoifP1UVBVRb")],
      },
      { info: { role: "user" }, parts: [{ type: "text", text: "next" }] },
    ]
    const hooks = makeHooks({
      contextInjector: async () => {
        throw new Error("simulating upstream hook failure")
      },
      toolPair: createRealToolPairValidator(),
    })

    //#when
    await runHandler(hooks, messages)

    //#then
    expect(messages).toHaveLength(4)
    expect(readToolStatus(messages[1])).toEqual("error")
    expect(readToolStatus(messages[2])).toEqual("error")
    expect(messages[3]?.parts).toEqual([{ type: "text", text: "next" }])
  })

  it("keeps a tool-pair repair separate from reminder request identity", async () => {
    //#given
    const sessionID = "ses_tool_pair_reminder"
    const categorySkillReminder = createCategorySkillReminderHook({} as never)
    updateSessionAgent(sessionID, "Sisyphus")
    for (const [index, tool] of ["read", "grep", "glob"].entries()) {
      await categorySkillReminder["tool.execute.after"](
        { tool, sessionID, callID: `call_${index}` },
        { title: tool, output: "unchanged", metadata: {} },
      )
    }
    const hooks = {
      ...makeHooks({}),
      toolPairValidator: createToolPairValidatorHook(),
      categorySkillReminder,
    } as CreatedHooks
    const messages: TestMessage[] = [
      {
        info: { id: "msg_real_request", role: "user", sessionID },
        parts: [{ type: "text", text: "continue the real request" }],
      },
      {
        info: { id: "msg_orphaned_tool", role: "assistant", sessionID },
        parts: [createRunningToolPart("toolu_missing_result")],
      },
    ]

    //#when
    await runHandler(hooks, messages)

    //#then
    expect(messages).toHaveLength(2)
    expect(readToolStatus(messages[1])).toEqual("error")
    expect(messages[0]?.parts[0]).toMatchObject({
      id: "prt_category_skill_reminder_msg_real_request",
      messageID: "msg_real_request",
      sessionID,
      synthetic: true,
      type: "text",
    })
    expect(messages[0]?.parts[1]).toEqual({ type: "text", text: "continue the real request" })
  })

  it("does not throw when tool-pair-validator itself fails", async () => {
    //#given
    const hooks = makeHooks({
      toolPair: async () => {
        throw new Error("validator boom")
      },
    })

    //#when / #then
    await runHandler(hooks, [])
  })

  it("#given a completed assistant response tail #when messages transform runs again #then it does not synthesize a continuation user turn", async () => {
    //#given
    const messages: TestMessage[] = [
      { info: { role: "user" }, parts: [{ type: "text", text: "work on this" }] },
      { info: { role: "assistant" }, parts: [{ type: "text", text: "completed assistant answer" }] },
    ]

    //#when
    await runHandler(makeHooks({}), messages)

    //#then
    expect(messages).toHaveLength(2)
    expect(messages.at(-1)?.info.role).toBe("assistant")
  })

  it("#given an Anthropic Opus 4.7 history ends with an ordinary assistant tail #when messages transform runs #then it appends a synthetic user recovery turn", async () => {
    //#given
    const messages: TestMessage[] = [
      {
        info: {
          id: "msg_user",
          role: "user",
          sessionID: "ses_opus47_prefill",
          agent: "sisyphus",
          model: { providerID: "anthropic", modelID: "claude-opus-4-7" },
          system: "system-prompt",
          tools: { bash: true },
        },
        parts: [{ type: "text", text: "finish the debugging report" }],
      },
      {
        info: {
          id: "msg_assistant",
          role: "assistant",
          sessionID: "ses_opus47_prefill",
        },
        parts: [{ type: "text", text: "## 정리 — 완료" }],
      },
    ]

    //#when
    await runHandler(makeHooks({}), messages)

    //#then
    expect(messages).toHaveLength(3)
    expect(messages.at(-1)?.info).toMatchObject({
      role: "user",
      sessionID: "ses_opus47_prefill",
      agent: "sisyphus",
      model: { providerID: "anthropic", modelID: "claude-opus-4-7" },
      system: "system-prompt",
      tools: { bash: true },
    })
    expect(messages.at(-1)?.parts[0]).toMatchObject({
      type: "text",
      text: "[internal] Continue from the previous assistant state.",
      synthetic: true,
    })
  })

  it("#given an Anthropic Opus 4.8 history ends with an ordinary assistant tail #when messages transform runs #then it appends a synthetic user recovery turn", async () => {
    //#given
    const messages: TestMessage[] = [
      {
        info: {
          id: "msg_user_opus48",
          role: "user",
          sessionID: "ses_opus48_prefill",
          agent: "sisyphus",
          model: { providerID: "anthropic", modelID: "claude-opus-4-8" },
          system: "system-prompt",
          tools: { bash: true },
        },
        parts: [{ type: "text", text: "finish the debugging report" }],
      },
      {
        info: {
          id: "msg_assistant_opus48",
          role: "assistant",
          sessionID: "ses_opus48_prefill",
        },
        parts: [{ type: "text", text: "done" }],
      },
    ]

    //#when
    await runHandler(makeHooks({}), messages)

    //#then
    expect(messages).toHaveLength(3)
    expect(messages.at(-1)?.info).toMatchObject({
      role: "user",
      sessionID: "ses_opus48_prefill",
      agent: "sisyphus",
      model: { providerID: "anthropic", modelID: "claude-opus-4-8" },
      system: "system-prompt",
      tools: { bash: true },
    })
    expect(messages.at(-1)?.parts[0]).toMatchObject({
      type: "text",
      text: "[internal] Continue from the previous assistant state.",
      synthetic: true,
    })
  })

  it("#given an Anthropic Fable history ends with an ordinary assistant tail #when messages transform runs #then it appends the same synthetic user recovery turn as Mythos", async () => {
    // Fable and Mythos ship as one release pair; both reject assistant prefill.
    const models = [
      { providerID: "anthropic", modelID: "claude-mythos-5" },
      { providerID: "anthropic", modelID: "claude-fable-5" },
      { providerID: "anthropic", modelID: "claude-fable-5-1" },
      { providerID: "anthropic", modelID: "claude-fable-5-2" },
      { providerID: "aws-bedrock-anthropic", modelID: "us.anthropic.claude-fable-5-2" },
      { providerID: "openrouter", modelID: "anthropic/claude-fable-5.2" },
    ]

    for (const model of models) {
      //#given
      const label = `${model.providerID}/${model.modelID}`
      const messages: TestMessage[] = [
        {
          info: { id: "msg_user_fable", role: "user", sessionID: "ses_fable_prefill", model },
          parts: [{ type: "text", text: "finish the debugging report" }],
        },
        {
          info: { id: "msg_assistant_fable", role: "assistant", sessionID: "ses_fable_prefill" },
          parts: [{ type: "text", text: "done" }],
        },
      ]

      //#when
      await runHandler(makeHooks({}), messages)

      //#then
      expect(messages, label).toHaveLength(3)
      expect(messages.at(-1)?.info, label).toMatchObject({ role: "user", sessionID: "ses_fable_prefill", model })
      expect(messages.at(-1)?.parts[0], label).toMatchObject({
        type: "text",
        text: "[internal] Continue from the previous assistant state.",
        synthetic: true,
      })
    }
  })

  it("#given rejecting model metadata is only on the assistant tail #when messages transform runs #then it appends a synthetic user recovery turn", async () => {
    //#given
    const messages: TestMessage[] = [
      {
        info: {
          id: "msg_user_assistant_model_fallback",
          role: "user",
          sessionID: "ses_assistant_model_fallback",
          agent: "sisyphus",
          system: "system-prompt",
          tools: { bash: true },
        },
        parts: [{ type: "text", text: "continue" }],
      },
      {
        info: {
          id: "msg_assistant_model_fallback",
          role: "assistant",
          sessionID: "ses_assistant_model_fallback",
          model: { providerID: "anthropic", modelID: "claude-opus-4-6" },
        },
        parts: [{ type: "text", text: "done" }],
      },
    ]

    //#when
    await runHandler(makeHooks({}), messages)

    //#then
    expect(messages).toHaveLength(3)
    expect(messages.at(-1)?.info).toMatchObject({
      role: "user",
      sessionID: "ses_assistant_model_fallback",
      agent: "sisyphus",
      model: { providerID: "internal", modelID: "assistant-prefill-guard" },
      system: "system-prompt",
      tools: { bash: true },
    })
    expect(messages.at(-1)?.parts[0]).toMatchObject({
      type: "text",
      text: "[internal] Continue from the previous assistant state.",
      synthetic: true,
    })
  })

  it("#given multiple user turns and a rejecting assistant tail #when messages transform runs #then recovery copies the last user turn metadata", async () => {
    //#given
    const messages: TestMessage[] = [
      {
        info: {
          id: "msg_first_user",
          role: "user",
          sessionID: "ses_first_user",
          agent: "atlas",
          model: { providerID: "openai", modelID: "gpt-5.4" },
          system: "old-system",
          tools: { read: true },
        },
        parts: [{ type: "text", text: "first" }],
      },
      {
        info: {
          id: "msg_last_user",
          role: "user",
          sessionID: "ses_last_user",
          agent: "sisyphus",
          model: { providerID: "anthropic", modelID: "claude-opus-4-8" },
          system: "new-system",
          tools: { bash: true },
        },
        parts: [{ type: "text", text: "continue" }],
      },
      {
        info: {
          id: "msg_tail_without_session",
          role: "assistant",
        },
        parts: [{ type: "text", text: "done" }],
      },
    ]

    //#when
    await runHandler(makeHooks({}), messages)

    //#then
    expect(messages).toHaveLength(4)
    expect(messages.at(-1)?.info).toMatchObject({
      id: "msg_tail_without_session_prefill_recovery",
      role: "user",
      sessionID: "ses_last_user",
      agent: "sisyphus",
      model: { providerID: "anthropic", modelID: "claude-opus-4-8" },
      system: "new-system",
      tools: { bash: true },
    })
    expect(messages.at(-1)?.parts[0]).toMatchObject({
      sessionID: "ses_last_user",
      messageID: "msg_tail_without_session_prefill_recovery",
      type: "text",
      text: "[internal] Continue from the previous assistant state.",
      synthetic: true,
    })
  })

  it("#given an earlier compaction continuation but the last user turn is ordinary #when messages transform runs #then it does not recover the assistant tail", async () => {
    //#given
    const messages: TestMessage[] = [
      {
        info: { role: "user" },
        parts: [
          {
            type: "text",
            text: `[session recovered - continuing previous task]\n${OMO_INTERNAL_INITIATOR_MARKER}`,
            synthetic: true,
            metadata: { compaction_continue: true },
          },
        ],
      },
      { info: { role: "user" }, parts: [{ type: "text", text: "ordinary follow-up" }] },
      { info: { role: "assistant" }, parts: [{ type: "text", text: "completed assistant answer" }] },
    ]

    //#when
    await runHandler(makeHooks({}), messages)

    //#then
    expect(messages).toHaveLength(3)
    expect(messages.at(-1)?.info.role).toBe("assistant")
  })

  it("#given hooks leave an unsupported assistant tail #when messages transform runs #then recovery happens after hook validation", async () => {
    //#given
    const observedTailRoles: Array<TestMessage["info"]["role"] | undefined> = []
    const messages: TestMessage[] = [
      {
        info: {
          id: "msg_user_recovery_timing",
          role: "user",
          sessionID: "ses_recovery_timing",
          agent: "sisyphus",
          model: { providerID: "anthropic", modelID: "claude-opus-4-8" },
        },
        parts: [{ type: "text", text: "continue" }],
      },
      {
        info: {
          id: "msg_assistant_recovery_timing",
          role: "assistant",
          sessionID: "ses_recovery_timing",
        },
        parts: [{ type: "text", text: "done" }],
      },
    ]
    const hooks = makeHooks({
      toolPair: async (_input, output) => {
        observedTailRoles.push(output.messages.at(-1)?.info.role)
      },
    })

    //#when
    await runHandler(hooks, messages)

    //#then
    expect(observedTailRoles).toEqual(["assistant"])
    expect(messages.at(-1)?.info.role).toBe("user")
    expect(messages.at(-1)?.parts[0]).toMatchObject({
      type: "text",
      text: "[internal] Continue from the previous assistant state.",
      synthetic: true,
    })
  })

  it("#given the assistant tail identifies a rejecting Anthropic model after an allowed user model #when messages transform runs #then it appends a synthetic user recovery turn", async () => {
    //#given
    const messages: TestMessage[] = [
      {
        info: {
          id: "msg_user_allowed_then_rejecting_assistant",
          role: "user",
          sessionID: "ses_allowed_then_rejecting_assistant",
          agent: "sisyphus",
          model: { providerID: "openai", modelID: "gpt-5.4" },
        },
        parts: [{ type: "text", text: "continue" }],
      },
      {
        info: {
          id: "msg_assistant_rejecting_metadata",
          role: "assistant",
          sessionID: "ses_allowed_then_rejecting_assistant",
          model: { providerID: "anthropic", modelID: "claude-opus-4-6" },
        },
        parts: [{ type: "text", text: "done" }],
      },
    ]

    //#when
    await runHandler(makeHooks({}), messages)

    //#then
    expect(messages).toHaveLength(3)
    expect(messages.at(-1)?.info).toMatchObject({
      role: "user",
      sessionID: "ses_allowed_then_rejecting_assistant",
      agent: "sisyphus",
      model: { providerID: "openai", modelID: "gpt-5.4" },
    })
    expect(messages.at(-1)?.parts[0]).toMatchObject({
      type: "text",
      text: "[internal] Continue from the previous assistant state.",
      synthetic: true,
    })
  })

  it("#given an Anthropic-family provider history ends with a rejecting assistant tail #when messages transform runs #then it appends a synthetic user recovery turn", async () => {
    //#given
    const messages: TestMessage[] = [
      {
        info: {
          id: "msg_user_vertex_anthropic",
          role: "user",
          sessionID: "ses_vertex_anthropic",
          agent: "sisyphus",
          model: { providerID: "google-vertex-anthropic", modelID: "claude-opus-4-7" },
        },
        parts: [{ type: "text", text: "continue" }],
      },
      {
        info: {
          id: "msg_assistant_vertex_anthropic",
          role: "assistant",
          sessionID: "ses_vertex_anthropic",
        },
        parts: [{ type: "text", text: "done" }],
      },
    ]

    //#when
    await runHandler(makeHooks({}), messages)

    //#then
    expect(messages).toHaveLength(3)
    expect(messages.at(-1)?.info).toMatchObject({
      role: "user",
      sessionID: "ses_vertex_anthropic",
      agent: "sisyphus",
      model: { providerID: "google-vertex-anthropic", modelID: "claude-opus-4-7" },
    })
    expect(messages.at(-1)?.parts[0]).toMatchObject({
      type: "text",
      text: "[internal] Continue from the previous assistant state.",
      synthetic: true,
    })
  })

  it("#given rejecting model metadata uses direct provider and model fields #when messages transform runs #then it appends a synthetic user recovery turn", async () => {
    //#given
    const messages: TestMessage[] = [
      {
        info: {
          id: "msg_user_direct_model",
          role: "user",
          sessionID: "ses_direct_model",
          agent: "sisyphus",
          providerID: "anthropic",
          modelID: "claude-sonnet-4.6",
          system: "system-prompt",
          tools: { bash: true },
        },
        parts: [{ type: "text", text: "continue" }],
      },
      {
        info: {
          id: "msg_assistant_direct_model",
          role: "assistant",
          sessionID: "ses_direct_model",
        },
        parts: [{ type: "text", text: "done" }],
      },
    ]

    //#when
    await runHandler(makeHooks({}), messages)

    //#then
    expect(messages).toHaveLength(3)
    expect(messages.at(-1)?.info).toMatchObject({
      role: "user",
      sessionID: "ses_direct_model",
      agent: "sisyphus",
      model: { providerID: "anthropic", modelID: "claude-sonnet-4.6" },
      system: "system-prompt",
      tools: { bash: true },
    })
    expect(messages.at(-1)?.parts[0]).toMatchObject({
      type: "text",
      text: "[internal] Continue from the previous assistant state.",
      synthetic: true,
    })
  })

  it("#given models that still allow assistant prefill or missing model metadata #when messages transform runs #then it keeps the assistant tail unchanged", async () => {
    //#given
    const scenarios: Array<{ name: string; userInfo: TestMessage["info"] }> = [
      {
        name: "openai",
        userInfo: {
          role: "user",
          model: { providerID: "openai", modelID: "gpt-5.4" },
        },
      },
      {
        name: "anthropic allowed",
        userInfo: {
          role: "user",
          model: { providerID: "anthropic", modelID: "claude-sonnet-4-5" },
        },
      },
      {
        name: "missing model",
        userInfo: { role: "user" },
      },
      {
        name: "non-anthropic provider",
        userInfo: {
          role: "user",
          model: { providerID: "openai", modelID: "claude-opus-4-7" },
        },
      },
    ]

    for (const scenario of scenarios) {
      const messages: TestMessage[] = [
        { info: scenario.userInfo, parts: [{ type: "text", text: scenario.name }] },
        { info: { role: "assistant" }, parts: [{ type: "text", text: "completed assistant answer" }] },
      ]

      //#when
      await runHandler(makeHooks({}), messages)

      //#then
      expect(messages, scenario.name).toHaveLength(2)
      expect(messages.at(-1)?.info.role, scenario.name).toBe("assistant")
    }
  })

  it("#given an internal compaction continuation reaches an assistant prefill tail #when messages transform runs #then it appends a synthetic user recovery turn", async () => {
    //#given
    const messages: TestMessage[] = [
      { info: { role: "user" }, parts: [{ type: "text", text: "work on this" }] },
      {
        info: { role: "user" },
        parts: [
          {
            type: "text",
            text: `[session recovered - continuing previous task]\n${OMO_INTERNAL_INITIATOR_MARKER}`,
            synthetic: true,
            metadata: { compaction_continue: true },
          },
        ],
      },
      { info: { role: "assistant" }, parts: [{ type: "text", text: "partial assistant tail" }] },
    ]

    //#when
    await runHandler(makeHooks({}), messages)

    //#then
    expect(messages.at(-1)?.info).toMatchObject({ role: "user" })
    expect(messages.at(-1)?.parts[0]).toMatchObject({
      type: "text",
      text: "[internal] Continue from the previous assistant state.",
      synthetic: true,
    })
  })

  it("#given an allowed model compaction continuation reaches an assistant tail #when messages transform runs #then it still appends a synthetic user recovery turn", async () => {
    //#given
    const messages: TestMessage[] = [
      {
        info: {
          role: "user",
          model: { providerID: "openai", modelID: "gpt-5.4" },
        },
        parts: [
          {
            type: "text",
            text: `[session recovered - continuing previous task]\n${OMO_INTERNAL_INITIATOR_MARKER}`,
            synthetic: true,
            metadata: { compaction_continue: true },
          },
        ],
      },
      { info: { role: "assistant" }, parts: [{ type: "text", text: "partial assistant tail" }] },
    ]

    //#when
    await runHandler(makeHooks({}), messages)

    //#then
    expect(messages.at(-1)?.info).toMatchObject({ role: "user" })
    expect(messages.at(-1)?.parts[0]).toMatchObject({
      type: "text",
      text: "[internal] Continue from the previous assistant state.",
      synthetic: true,
    })
  })

  it("#given a compaction continuation whose assistant tail ends in a tool call #when messages transform runs #then it does not append a recovery turn", async () => {
    //#given
    const messages: TestMessage[] = [
      createCompactionContinuationTurn({ providerID: "openai", modelID: "gpt-5.4" }),
      createAssistantTail([
        { type: "step-start" },
        { type: "text", text: "reading the file" },
        createToolPart("call_read", "completed"),
        { type: "step-finish" },
      ]),
    ]

    //#when
    await runHandler(makeHooks({}), messages)

    //#then
    expect(messages).toHaveLength(2)
    expect(messages.at(-1)?.info.role).toBe("assistant")
  })

  it("#given a prefill-rejecting model whose assistant tail ends in a tool call in any state #when messages transform runs #then it does not append a recovery turn", async () => {
    for (const status of ["completed", "error", "pending", "running"]) {
      //#given
      const messages: TestMessage[] = [
        {
          info: { role: "user", model: { providerID: "anthropic", modelID: "claude-opus-4-7" } },
          parts: [{ type: "text", text: "run the tests" }],
        },
        createAssistantTail([{ type: "step-start" }, createToolPart("call_bash", status), { type: "step-finish" }]),
      ]

      //#when
      await runHandler(makeHooks({}), messages)

      //#then
      expect(messages, status).toHaveLength(2)
      expect(messages.at(-1)?.info.role, status).toBe("assistant")
    }
  })

  it("#given a compaction continuation whose last assistant step is text after an earlier tool step #when messages transform runs #then it still appends a recovery turn", async () => {
    //#given
    const messages: TestMessage[] = [
      createCompactionContinuationTurn({ providerID: "anthropic", modelID: "claude-opus-4-7" }),
      createAssistantTail([
        { type: "step-start" },
        createToolPart("call_read", "completed"),
        { type: "step-finish" },
        { type: "step-start" },
        { type: "text", text: "partial assistant tail" },
        { type: "step-finish" },
      ]),
    ]

    //#when
    await runHandler(makeHooks({}), messages)

    //#then
    expect(messages).toHaveLength(3)
    expect(messages.at(-1)?.parts[0]).toMatchObject({
      type: "text",
      text: "[internal] Continue from the previous assistant state.",
      synthetic: true,
    })
  })

  it("#given a prefill-rejecting model whose assistant tail ends in a provider-executed tool #when messages transform runs #then it still appends a recovery turn", async () => {
    //#given
    const messages: TestMessage[] = [
      {
        info: { role: "user", model: { providerID: "anthropic", modelID: "claude-opus-4-7" } },
        parts: [{ type: "text", text: "search the web" }],
      },
      createAssistantTail([
        { type: "step-start" },
        { ...createToolPart("call_search", "completed"), metadata: { providerExecuted: true } },
        { type: "step-finish" },
      ]),
    ]

    //#when
    await runHandler(makeHooks({}), messages)

    //#then
    expect(messages).toHaveLength(3)
    expect(messages.at(-1)?.info.role).toBe("user")
  })
})

function createCompactionContinuationTurn(model: { providerID: string; modelID: string }): TestMessage {
  return {
    info: { role: "user", model },
    parts: [
      {
        type: "text",
        text: `[session recovered - continuing previous task]\n${OMO_INTERNAL_INITIATOR_MARKER}`,
        synthetic: true,
        metadata: { compaction_continue: true },
      },
    ],
  }
}

function createAssistantTail(parts: TestPart[]): TestMessage {
  return { info: { role: "assistant", id: "msg_assistant_tail" }, parts }
}

function createToolPart(callID: string, status: string): TestPart {
  return {
    id: `prt_${callID}`,
    type: "tool",
    callID,
    tool: "bash",
    state: { status, input: {}, time: { start: 1_700_000_000_000, end: 1_700_000_000_500 } },
  }
}

function createRealToolPairValidator(): TransformHook {
  const validator = createToolPairValidatorHook()
  const handler = validator["experimental.chat.messages.transform"]
  if (!handler) throw new Error("validator missing transform")
  return handler as never
}

function createRunningToolPart(callID: string): TestPart {
  return {
    id: `prt_${callID}`,
    type: "tool",
    callID,
    tool: "bash",
    state: { status: "running", input: {}, time: { start: 1_700_000_000_000 } },
  }
}

function readToolStatus(message: TestMessage | undefined): string | undefined {
  const state = message?.parts.find((part) => part.type === "tool")?.state
  return typeof state?.status === "string" ? state.status : undefined
}
