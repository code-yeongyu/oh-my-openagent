import { expect, test } from "bun:test"
import {
  admitAgreement,
  changeLedger,
  decideCommand,
  DEFAULT_AGREEMENTS_POLICY,
  readLedger,
} from "@oh-my-opencode/memory-core"
import { boundFixture, IDENTITY } from "./tools.test-support"
import {
  MemoryFakeExtensionAPI,
  componentContext,
  loadedMemoryConfig,
  memorySettings,
  sessionContext,
} from "./memory.test-support"
import { createMemoryWiring } from "./wiring"

const now = new Date(2027, 0, 1, 12).getTime()
const author = { agentId: IDENTITY, authorName: "test" }
const quote = "Always verify it"
const rule = "Review drafts before publication"

async function setup() {
  const { context, repo } = await boundFixture()
  await changeLedger(repo, author, (ops) => decideCommand(ops, { op: "add", scope: "global", text: rule }, now - 3))
  for (const sender of [undefined, { id: "two" }]) {
    const text = sender ? "Private message from another person" : quote
    await changeLedger(repo, author, (ops) =>
      admitAgreement(
        {
          action: "new",
          quote: text,
          text: "Verify",
          date: "2027-01-01",
          source: { sessionId: "original", messageId: sender?.id ?? "first" },
        },
        {
          ops,
          now,
          policy: DEFAULT_AGREEMENTS_POLICY,
          evidence: () => ({ origin: "person", text, sender, sentAt: new Date(now - 1).toISOString() }),
        },
      ),
    )
  }
  const turn = async (
    id: string,
    {
      child = false,
      hasUI = true,
      attribution = "user",
      source = "interactive",
      trigger = "prompt",
      prompt = "hello",
      systemPrompt = "base",
      budget = 30000,
      preview = false,
      foreign = false,
    } = {},
  ) => {
    const pi = new MemoryFakeExtensionAPI()
    const wiring = createMemoryWiring({
      sessions: new Map([
        [id, { context: foreign ? { ...context, binding: { ...context.binding, identity: "other" } } : context }],
      ]),
      loadConfig: () => loadedMemoryConfig(memorySettings({ compile_warn_tokens: budget })),
      cwd: () => repo.dir,
      env: child ? { OMO_SENPI_TASK_RPC_CHILD: "1" } : {},
      now: () => now,
    })
    wiring.registerStatic(pi, componentContext())
    const session = sessionContext({ sessionId: id })
    const ctx = { ...session, hasUI, sessionManager: { ...session.sessionManager, getBranch: () => [] } }
    await pi.dispatch("input", { type: "input", inputId: id, text: prompt, source, attribution }, ctx)
    const [result] = await pi.dispatch(
      "before_agent_start",
      { type: "before_agent_start", systemPrompt, prompt, trigger, preview },
      ctx,
    )
    await wiring.onSessionShutdown({ sessionId: id, reason: "quit", deadlineAt: Date.now() + 5000, eventCtx: ctx })
    const projection = result as { message?: { content: string }; systemPrompt: string }
    const content = projection.message?.content ?? ""
    const fields = (content + "\n" + projection.systemPrompt).split("\n").find((line) => line.startsWith("[{"))
    return { questions: fields ? JSON.parse(fields) : [], content, prompt: projection.systemPrompt }
  }
  return { turn, repo }
}

test("two interactive starts deliver once, only to the speaker, and silence admits nothing", async () => {
  // given
  const { turn, repo } = await setup()
  // when
  const results = await Promise.all([turn("left"), turn("right")])
  // then
  expect(results.flatMap((r) => r.questions)).toMatchObject([{ quote, why: "no_target", day: "2027-01-01" }])
  const view = await readLedger(repo)
  expect(view.ops.filter((o) => o.op === "asked")).toHaveLength(1)
  expect(view.refused).toHaveLength(2)
  expect(view.rows.map((r) => r.text)).toEqual([rule])
})

test("only a person at the bound interactive parent can consume today's batch", async () => {
  // given
  const { turn, repo } = await setup()
  // when
  for (const options of [
    { child: true },
    { hasUI: false },
    { attribution: "agent" },
    { source: "extension" },
    { trigger: "delivery" },
    { preview: true },
    { foreign: true },
    { prompt: "<hc from=other>hello" },
  ]) {
    const result = await turn("blocked", options)
    expect(result.content + result.prompt).not.toContain(quote)
    expect(result.content + result.prompt).not.toContain("Private message from another person")
  }
  // then
  expect((await readLedger(repo)).ops.some((o) => o.op === "asked")).toBe(false)
  expect((await turn("person")).questions).toMatchObject([{ quote }])
})

test("a full memory block keeps the rule and leaves the batch for a later turn", async () => {
  // given
  const { turn, repo } = await setup()
  // when
  const result = await turn("full", { budget: 1 })
  // then
  expect(result.prompt).toContain(rule)
  expect(result.questions).toEqual([])
  expect((await readLedger(repo)).ops.some((o) => o.op === "asked")).toBe(false)
  expect((await turn("room")).questions).toMatchObject([{ quote }])
})

test("the question lasts one turn and never enters persisted messages", async () => {
  // given
  const { turn } = await setup()
  // when
  const first = await turn("parent")
  const later = await turn("parent", { attribution: "agent", systemPrompt: first.prompt })
  // then
  expect(first.content).not.toContain(quote)
  expect(first.prompt).toContain(quote)
  expect(later.prompt + later.content).not.toContain(quote)
})
