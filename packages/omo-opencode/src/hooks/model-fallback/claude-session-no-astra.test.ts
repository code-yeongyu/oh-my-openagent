/// <reference types="bun-types" />

import { unsafeTestValue } from "../../../../../test-support/unsafe-test-value"
import { beforeEach, describe, expect, test } from "bun:test"
import { _resetMemCacheForTesting } from "../../shared/connected-providers-cache"

const { createModelFallbackHook, setPendingModelFallback, setSessionFallbackChain } = await import(
  `./hook?test=${Date.now()}-${Math.random()}`
)

type ChatMessageHook = {
  "chat.message"?: (
    input: { sessionID: string },
    output: { message: Record<string, unknown>; parts: Array<{ type: string; text?: string }> },
  ) => Promise<void>
}

async function nextModelAfterError(
  modelFallback: ReturnType<typeof createModelFallbackHook>,
  sessionID: string,
  providerID: string,
  modelID: string,
): Promise<unknown> {
  expect(setPendingModelFallback(modelFallback, sessionID, "momus", providerID, modelID)).toBe(true)
  const output = { message: { model: { providerID, modelID } }, parts: [{ type: "text", text: "continue" }] }
  await unsafeTestValue<ChatMessageHook>(modelFallback)["chat.message"]?.({ sessionID }, output)
  return output.message.model
}

describe("built-in fallback from a Claude session (#17533)", () => {
  let modelFallback: ReturnType<typeof createModelFallbackHook>

  beforeEach(() => {
    modelFallback = createModelFallbackHook()
    _resetMemCacheForTesting()
  })

  test("#given momus on Claude Opus with only its built-in chain #when it fails #then the next model is not Astra", async () => {
    const next = await nextModelAfterError(modelFallback, "ses_claude_no_astra", "anthropic", "claude-opus-5-6")

    expect(next).toMatchObject({ providerID: "anthropic", modelID: "claude-opus-5-5" })
  })

  test("#given momus on Astra with only its built-in chain #when it fails #then the chain is unchanged and moves on to Claude", async () => {
    const next = await nextModelAfterError(modelFallback, "ses_astra_keeps_chain", "openai", "gpt-6.3-astra")

    expect(next).toMatchObject({ providerID: "anthropic", modelID: "claude-opus-5-6" })
  })

  test("#given a user chain that names Astra after Claude #when a Claude session fails #then the user's chain is followed", async () => {
    setSessionFallbackChain(modelFallback, "ses_user_chain", [{ providers: ["openai"], model: "gpt-6.3-astra" }])

    const next = await nextModelAfterError(modelFallback, "ses_user_chain", "anthropic", "claude-opus-5-6")

    expect(next).toMatchObject({ providerID: "openai", modelID: "gpt-6.3-astra" })
  })
})
