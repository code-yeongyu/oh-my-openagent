import { expect, test } from "bun:test"
import { ExtensionRunner } from "@code-yeongyu/senpi"

import { deepFreeze } from "../../test-support/deep-freeze"
import { FakeExtensionAPI, withInertSenpiSeams } from "../../test-support/fake-extension-api"
import { wireDagVerificationContext } from "../components/task/dag-verification-context"
import { TaskRuntimeContext } from "../components/task/runtime-context"
import { createSessionArming, createUltraworkComponent } from "../components/ultrawork"
import {
  AuthStorage,
  convertToLlm,
  createEventBus,
  createExtensionRuntime,
  loadExtensionFromFactory,
  ModelRegistry,
  SessionManager,
} from "../senpi-test-runtime"
import { composeOmoSenpiExtension } from "./compose"
import type { OmoSenpiComponent } from "./types"

type ReplayMessage = Parameters<ExtensionRunner["emitContext"]>[0][number]
type AssistantMessage = Extract<ReplayMessage, { role: "assistant" }>

function assistant(content: unknown[]): AssistantMessage {
  return {
    role: "assistant",
    api: "openai-completions",
    provider: "replay-fixture",
    model: "replay-fixture",
    // A partial assistant block can reach replay before it has a string body.
    content: content as AssistantMessage["content"],
    stopReason: "stop",
    usage: {
      input: 1,
      output: 2,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 3,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    timestamp: 1,
  }
}

async function contextRunner(components: OmoSenpiComponent[] = []): Promise<ExtensionRunner> {
  const cwd = process.cwd()
  const runtime = createExtensionRuntime()
  const bus = createEventBus()
  const extension = await loadExtensionFromFactory(composeOmoSenpiExtension(components, { env: {} }), cwd, bus, runtime)
  return new ExtensionRunner(
    [extension],
    runtime,
    cwd,
    SessionManager.inMemory(),
    ModelRegistry.inMemory(AuthStorage.inMemory()),
    bus,
  )
}

const nextUser = { role: "user", content: "next", timestamp: 2 } as const
const signedText = { type: "text", text: "keep", textSignature: "text-signature" } as const
const emptyText = { type: "text", text: "" } as const

test("#given an assistant turn with only incomplete text #when Senpi replays it #then the next user turn is sent alone", async () => {
  const runner = await contextRunner()
  const history = [assistant([{ type: "text" }]), nextUser]
  const original = structuredClone(history)

  const context = await runner.emitContext(history)

  expect(convertToLlm(context)).toEqual([nextUser])
  expect(history).toEqual(original)
})

test("#given every omo context hook and a frozen transcript #when Senpi prepares a request #then the hooks read the live messages and Senpi makes no copy", async () => {
  const runner = await contextRunner([
    createUltraworkComponent(createSessionArming()),
    {
      name: "dag-verification-context",
      register: (pi) => wireDagVerificationContext(pi, new TaskRuntimeContext(process.cwd())),
    },
  ])
  const errors: unknown[] = []
  runner.onError((error) => errors.push(error))
  const history = deepFreeze([assistant([signedText]), { ...nextUser }])

  const context = await runner.emitContext(history)

  expect(errors).toEqual([])
  expect(context).toHaveLength(history.length)
  expect(context[0]).toBe(history[0])
  expect(context[1]).toBe(history[1])
})

test("#given a frozen transcript with an incomplete block #when Senpi replays it #then the rewrite is a new message beside the untouched ones", async () => {
  const runner = await contextRunner()
  const history = deepFreeze([assistant([signedText, { type: "text" }]), { ...nextUser }])

  const context = await runner.emitContext(history)

  expect(context[0]).not.toBe(history[0])
  expect(convertToLlm(context)).toEqual([{ ...history[0], content: [signedText] }, nextUser])
  expect(context[1]).toBe(history[1])
})

test("#given a legacy tool marker and partial blocks #when Senpi rewrites replay #then valid blocks and metadata survive", async () => {
  const runner = await contextRunner()
  const legacy = { type: "text", text: "[Tool Call: read (id: old)]\nArguments: {}", textSignature: "old" }
  const thinking = { type: "thinking", thinking: "keep thought", thinkingSignature: "thinking-signature" } as const
  const call = { type: "toolCall", name: "read", id: "native", arguments: { path: "test" } } as const
  const message = assistant([
    legacy,
    { type: "text", text: 12 },
    null,
    thinking,
    signedText,
    undefined,
    emptyText,
    call,
  ])
  const history = [message, nextUser]
  const original = structuredClone(history)

  const context = await runner.emitContext(history)

  expect(convertToLlm(context)).toEqual([
    {
      ...message,
      content: [
        { type: "text", text: "The read call did not run. Proposed input: {}" },
        thinking,
        signedText,
        emptyText,
        call,
      ],
    },
    nextUser,
  ])
  expect(history).toEqual(original)
})

test("#given a legacy marker beside incomplete text #when Senpi converts history without the context hook #then the replay scan does not throw", () => {
  // The session continuation check converts the stored projection directly, bypassing context hooks (#16902).
  const legacy = { type: "text", text: "[Tool Call: read (id: old)]\nArguments: {}" }
  const history = [assistant([legacy, { type: "text" }]), nextUser]

  const converted = convertToLlm(history)

  expect(converted.at(-1)).toEqual(nextUser)
  expect(converted[0]).toMatchObject({
    role: "assistant",
    content: [{ type: "text", text: "The read call did not run. Proposed input: {}" }, { type: "text" }],
  })
})

test("#given clean assistant history #when compose handles context #then it returns no replacement", async () => {
  const pi = withInertSenpiSeams(new FakeExtensionAPI())
  await composeOmoSenpiExtension([], { env: {} })(pi)
  const nonAssistant = { ...nextUser, content: [{ type: "text" }] }
  const messages = [assistant([signedText, emptyText]), nonAssistant]
  const original = structuredClone(messages)

  const results = await pi.dispatch("context", { type: "context", messages })

  expect(results.filter((result) => result !== undefined)).toEqual([])
  expect(messages).toEqual(original)
})
