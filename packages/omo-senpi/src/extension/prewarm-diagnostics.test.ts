import { expect, test } from "bun:test"
import { FakeExtensionAPI, withInertSenpiSeams } from "../../test-support/fake-extension-api"
import { SessionManager } from "../senpi-test-runtime"
import { composeOmoSenpiExtension } from "./compose"
import type { BeforeAgentStartHandlerOptions, ComponentLogger } from "./types"

async function fixture(options?: BeforeAgentStartHandlerOptions) {
  const pi = withInertSenpiSeams(new FakeExtensionAPI())
  const warnings: { readonly message: string; readonly details: unknown }[] = []
  const logger: ComponentLogger = {
    info() {},
    error() {},
    warn: (message, details) => {
      warnings.push({ message, details })
    },
  }
  await composeOmoSenpiExtension(
    [
      {
        name: "late-fixture",
        register(api) {
          api.on("session_start", () => {
            const event = "before_agent_start"
            api.on(event, () => undefined, options)
          })
        },
      },
    ],
    { logger },
  )(pi)
  return { pi, warnings }
}

/** A real session whose whole-history readers count their calls, so a test can see who streams the transcript. */
function countedSession() {
  const manager = SessionManager.inMemory(process.cwd())
  const reads = { count: 0 }
  const entries = manager.entries.bind(manager)
  const getEntries = manager.getEntries.bind(manager)
  manager.entries = (...args) => {
    reads.count++
    return entries(...args)
  }
  manager.getEntries = (...args) => {
    reads.count++
    return getEntries(...args)
  }
  return { manager, reads, ctx: { sessionManager: manager } }
}

test("#given a composed component #when it registers an unsafe handler at session_start #then its component and source are diagnosed", async () => {
  // given
  const { pi, warnings } = await fixture()
  expect(warnings).toEqual([])
  try {
    // when
    await pi.dispatch("session_start", { type: "session_start" })
    // then
    expect(warnings).toHaveLength(1)
    expect(warnings[0]?.details).toMatchObject({
      component: "late-fixture",
      previewSafe: false,
      source: expect.stringContaining("prewarm-diagnostics.test.ts:"),
    })
  } finally {
    await pi.dispatch("session_shutdown", { type: "session_shutdown" })
  }
})

test("#given a composed component #when it registers a preview-safe handler late #then no diagnostic is emitted", async () => {
  // given
  const { pi, warnings } = await fixture({ previewSafe: true })
  try {
    // when
    await pi.dispatch("session_start", { type: "session_start" })
    // then
    expect(warnings).toEqual([])
    expect(pi.handlers.filter(({ event }) => event === "before_agent_start").at(-1)?.options).toEqual({
      previewSafe: true,
    })
  } finally {
    await pi.dispatch("session_shutdown", { type: "session_shutdown" })
  }
})

test("#given a skipped prewarm after late registration #when post-start events read its entry repeatedly #then exactly one session warning names the reason and handler", async () => {
  // given
  const { pi, warnings } = await fixture()
  const reason = "before_agent_start handlers not registered previewSafe: /extensions/omo.js"
  const { manager, ctx } = countedSession()
  await pi.dispatch("session_start", { type: "session_start" }, ctx)
  manager.appendCustomEntry("prompt-cache-prewarm", { phase: "skipped", provider: "fixture", model: "fixture", reason })
  warnings.length = 0
  try {
    // when
    await pi.dispatch("resources_discover", { type: "resources_discover" }, ctx)
    await pi.dispatch("agent_start", { type: "agent_start" }, ctx)
    // then
    expect(warnings).toHaveLength(1)
    expect(warnings[0]?.details).toMatchObject({
      sessionId: manager.getSessionId(),
      reason,
      handlers: [
        {
          component: "late-fixture",
          previewSafe: false,
          source: expect.stringContaining("prewarm-diagnostics.test.ts:"),
        },
      ],
    })
  } finally {
    await pi.dispatch("session_shutdown", { type: "session_shutdown" })
  }
})

test("#given a warmed prewarm entry #when a post-start event reads it #then no warning is emitted", async () => {
  // given
  const { pi, warnings } = await fixture({ previewSafe: true })
  const { manager, ctx } = countedSession()
  try {
    // when
    await pi.dispatch("session_start", { type: "session_start" }, ctx)
    manager.appendCustomEntry("prompt-cache-prewarm", { phase: "warmed", provider: "fixture", model: "fixture" })
    await pi.dispatch("resources_discover", { type: "resources_discover" }, ctx)
    // then
    expect(warnings).toEqual([])
  } finally {
    await pi.dispatch("session_shutdown", { type: "session_shutdown" })
  }
})

// #15434: real sessions almost never get a prewarm entry, and a scan that streamed the whole history until it found
// one re-parsed the full transcript on every agent_start and agent_end of every session of a shared host.
test("#given a session that never records a prewarm #when many turns pass #then no lifecycle edge streams the whole history", async () => {
  // given
  const { pi, warnings } = await fixture({ previewSafe: true })
  const { manager, reads, ctx } = countedSession()
  for (let index = 0; index < 50; index++) manager.appendCustomEntry("fixture-history", { index })
  await pi.dispatch("session_start", { type: "session_start" }, ctx)
  try {
    // when
    for (let turn = 0; turn < 10; turn++) {
      await pi.dispatch("agent_start", { type: "agent_start" }, ctx)
      manager.appendCustomEntry("fixture-turn", { turn })
      await pi.dispatch("agent_end", { type: "agent_end" }, ctx)
    }
    // then
    expect(reads.count).toBe(0)
    expect(warnings).toEqual([])
  } finally {
    await pi.dispatch("session_shutdown", { type: "session_shutdown" }, ctx)
  }
})
