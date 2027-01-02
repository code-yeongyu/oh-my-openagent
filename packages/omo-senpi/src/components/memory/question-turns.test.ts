import { writeFile, unlink } from "node:fs/promises"
import { join } from "node:path"
import { expect, test } from "bun:test"
import {
  InFlightReads,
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
import { fakeCommandContext, invoke } from "./commands/commands.test-support"
import { createMemoryWriterLock } from "./engine-session"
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
      attended = true,
      aborted = false,
      stopReason = "stop",
      content: answer = [{ type: "text", text: "Done" }],
      fail = false,
      facts = true,
      agreements = true,
      sender = "",
      typing = false,
      queued = false,
      newInput = false,
      closed = false,
      bind = false,
      clock = now,
    } = {},
  ) => {
    const pi = new MemoryFakeExtensionAPI()
    const work = new InFlightReads()
    const wiring = createMemoryWiring({
      work,
      sessions: new Map([
        [id, { context: foreign ? { ...context, binding: { ...context.binding, identity: "other" } } : context }],
      ]),
      loadConfig: () =>
        loadedMemoryConfig(
          memorySettings({
            compile_warn_tokens: budget,
            facts: { ...memorySettings().facts, enabled: facts },
            agreements: { ...memorySettings().agreements, enabled: agreements },
          }),
        ),
      cwd: () => repo.dir,
      env: child ? { OMO_SENPI_TASK_RPC_CHILD: "1" } : {},
      now: () => clock,
    })
    wiring.registerStatic(pi, componentContext())
    const notifications: { message: string; level: string }[] = []
    const session = sessionContext({ sessionId: id, notifications })
    const ctx = {
      ...session,
      mode: source === "rpc" ? "rpc" : "tui",
      ui: { ...session.ui, setStatus() {}, getEditorText: () => (typing ? "draft" : "") },
      hasPendingMessages: () => queued,
      isIdle: () => true,
      hasUI,
      sessionManager: { ...session.sessionManager, getBranch: () => [] },
    }
    await pi.dispatch("session_start", { attended }, ctx)
    if (bind) await wiring.afterBind(pi, id, context, ctx)
    await pi.dispatch(
      "input",
      {
        type: "input",
        inputId: id,
        text: prompt,
        source,
        attribution,
        inputSender: sender ? { id: sender } : undefined,
      },
      ctx,
    )
    const [result] = await pi.dispatch(
      "before_agent_start",
      { type: "before_agent_start", systemPrompt, prompt, trigger, preview },
      ctx,
    )
    const lines = () => [
      ...notifications.map((n) => n.message).filter((m) => m.includes("/agreements")),
      ...pi.entries.flatMap((e) =>
        e.data && typeof e.data === "object" && "wish" in e.data ? [String(e.data.wish)] : [],
      ),
    ]
    expect(lines()).toEqual([])
    if (fail)
      pi.appendEntry = () => {
        throw Error("window closed")
      }
    await pi.dispatch(
      "agent_end",
      { type: "agent_end", aborted, messages: [{ role: "assistant", stopReason, content: answer }] },
      ctx,
    )
    const atEnd = lines()
    if (newInput) await pi.dispatch("input", { inputId: "next" }, ctx)
    if (closed) await pi.dispatch("session_shutdown", {}, ctx)
    await work.settled()
    if (source === "rpc" && attribution === "agent") {
      const commandCtx = { ...fakeCommandContext({ sessionId: id }), mode: "rpc" }
      expect(await invoke(pi, "agreements", "list", commandCtx)).not.toContain(quote)
    }
    await wiring.onSessionShutdown({ sessionId: id, reason: "quit", deadlineAt: Date.now() + 5000, eventCtx: ctx })
    const projection = result as { message?: { content: string }; systemPrompt: string }
    const content = projection.message?.content ?? ""
    return { atEnd, questions: lines(), content, prompt: projection.systemPrompt }
  }
  return { turn, repo, context }
}

test("two interactive starts deliver once, only to the speaker, and silence admits nothing", async () => {
  // given
  const { turn, repo } = await setup()
  // when
  const results = await Promise.all([turn("left"), turn("right")])
  // then
  const shown = results.flatMap((r) => r.questions)
  expect(shown).toHaveLength(1)
  expect(shown[0]).toContain(quote)
  expect(shown[0]).toContain("2027-01-01")
  expect(shown[0]).not.toContain("Private message")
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
    { typing: true },
    { queued: true },
    { newInput: true },
    { closed: true },
    { child: true },
    { source: "scheduled" },
    { source: "rpc", attribution: "agent" },
    { attended: false },
    { aborted: true },
    { content: [] },
    { content: [{ type: "text", text: " \n\u200b" }] },
    { content: [{ type: "thinking", text: "private" }] },
    { stopReason: "length" },
    { stopReason: "error" },
    { stopReason: "aborted" },
    { stopReason: "toolUse" },
    { agreements: false },
    { facts: false },
    { fail: true },
    { hasUI: false },
    { attribution: "agent" },
    { source: "extension" },
    { trigger: "delivery" },
    { preview: true },
    { foreign: true },
    { prompt: "<hc from=other>hello" },
  ]) {
    const result = await turn("blocked", options)
    expect(result.questions).toEqual([])
    expect(result.content + result.prompt).not.toContain(quote)
    expect(result.content + result.prompt).not.toContain("Private message from another person")
  }
  // then
  expect((await readLedger(repo)).ops.some((o) => o.op === "asked")).toBe(false)
  expect((await turn("person")).questions).toHaveLength(1)
})

test("the RPC speaker sees only their own question after the answer even when the prompt is full", async () => {
  // given
  const { turn, repo } = await setup()
  // when
  const result = await turn("rpc", { source: "rpc", prompt: "다시 확인해 줘", sender: "two", budget: 1 })
  // then
  expect(result.prompt).toContain(rule)
  expect(result.questions).toHaveLength(1)
  expect(result.questions[0]).toContain("Private message from another person")
  expect(result.questions[0]).not.toContain(quote)
  expect(result.questions[0]).toMatch(/\p{Script=Hangul}/u)
  const asked = (await readLedger(repo)).ops.find((o) => o.op === "asked")
  expect(result.questions[0]).toContain("/agreements drop question " + asked?.ids[0])
  expect(result.questions[0]).toContain("/agreements answer " + asked?.ids[0])
  expect((await turn("room")).questions).toEqual([])
})

test("the question never enters prompt or model messages", async () => {
  // given
  const { turn } = await setup()
  // when
  const first = await turn("parent")
  const later = await turn("parent", { attribution: "agent", systemPrompt: first.prompt })
  // then
  expect(first.content).not.toContain(quote)
  expect(first.prompt).not.toContain(quote)
  expect(later.prompt + later.content).not.toContain(quote)
})

test("a busy writer skips this answer and the next answer finishes before display", async () => {
  // given
  const { turn, context } = await setup()
  const lock = createMemoryWriterLock(context.identity, context.identityPaths, {})
  // when
  const start = performance.now()
  const busy = await lock("memory-write", () => turn("busy"))
  const duration = performance.now() - start
  const next = await turn("free")
  // then
  expect(busy.questions).toEqual([])
  expect(duration).toBeLessThan(2000)
  expect(next.atEnd).toEqual([])
  expect(next.questions).toHaveLength(1)
})

for (const retry of ["answer", "session start", "second process", "later receipt"]) {
  test("a failed save retries without display at the next " + retry, async () => {
    // given
    const { turn, repo } = await setup()
    const ref = (await repo.git.run(["symbolic-ref", "HEAD"])).stdout.trim()
    const lock = join(repo.dir, ".git", ref + ".lock")
    await writeFile(lock, "", { flag: "wx" })
    // when
    try {
      expect((await turn("first")).questions).toHaveLength(1)
      expect((await turn("second", { clock: now + 50 })).questions).toEqual([])
      expect((await readLedger(repo)).ops.filter((o) => o.op === "asked")).toHaveLength(0)
    } finally {
      await unlink(lock)
    }
    if (retry === "second process") {
      const child = Bun.spawn(
        [
          process.execPath,
          "-e",
          `
        const { GitMemoryRepo, deliverAgreementQuestions } = await import("@oh-my-opencode/memory-core")
        const repo = new GitMemoryRepo({dir:process.argv[1], agentId:"test"})
        await deliverAgreementQuestions(repo, undefined, {
          threshold:3, korean:false, now: () => ${now + 75},
          show(line) { console.log(line); return true },
        })
      `,
          repo.dir,
        ],
        { stdout: "pipe", stderr: "inherit" },
      )
      expect(await child.exited).toBe(0)
      expect(await new Response(child.stdout).text()).toBe("")
      expect((await readLedger(repo)).ops.filter((o) => o.op === "asked")).toMatchObject([{ at: now }])
    }
    if (retry === "later receipt") {
      const ids = (await readLedger(repo)).refused.map((q) => q.id)
      await changeLedger(repo, author, () => ({
        outcome: "ignored",
        ops: [{ op: "asked", ids, day: "2027-01-01", at: now + 75 }],
      }))
    }
    const next = await turn("retry", {
      clock: now + 100,
      bind: retry === "session start",
      aborted: retry === "session start",
    })
    // then
    expect(next.questions).toEqual([])
    const times = (await readLedger(repo)).ops.filter((o) => o.op === "asked").map((o) => o.at)
    expect(times.sort()).toEqual(retry === "later receipt" ? [now, now + 75] : [now])
  })
}
