import { expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import {
  applyFactsBatch,
  changeLedger,
  decideCommand,
  decode,
  encode,
  readLedger,
  pickAgreementQuestions,
  type MemoryToolCommit,
} from "@oh-my-opencode/memory-core"
import { createMemoryTools } from "./tools"
import { boundFixture, git, IDENTITY } from "./tools.test-support"

const timestamp = Date.UTC(2026, 0, 5)
const quote = "Keep the draft private"
const text = "Keep drafts private"
const rule = { command: "rule", text, quote, about: "drafts" } as const
const author = { agentId: IDENTITY, authorName: "Test" }
const entry = {
  type: "message",
  id: "m1",
  inputAttribution: "user",
  inputUnchanged: true,
  message: { role: "user", timestamp, content: "Please remember this. Keep the draft private." },
}

function session(branch: unknown[], id = "active") {
  return { sessionManager: { getSessionId: () => id, getBranch: () => branch, getEntries: () => [entry] } }
}

test("only the original words of a person on the active branch can supply a rule", async () => {
  // given
  const { context, repo } = await boundFixture()
  const [tool] = createMemoryTools(() => context)
  const head = await repo.head()
  const forged = { ...rule, source: "user" as const, user_quote: quote, speaker: "person", sentAt: timestamp }
  // when
  for (const ctx of [
    session([], "fork"),
    session([{ ...entry, inputAttribution: "agent" }]),
    session([{ ...entry, inputAttribution: undefined }]),
    session([{ ...entry, message: { ...entry.message, role: "assistant" } }]),
    session([{ ...entry, message: { ...entry.message, content: "keep the draft private" } }]),
    session([
      { type: "message", id: "m1", inputAttribution: "user", message: entry.message, inputText: "Other words" },
    ]),
    { sessionManager: { getSessionId: () => "fork", getEntries: () => [entry] } },
  ]) {
    const result = await tool.execute("save", forged, undefined, undefined, ctx)
    // then
    expect(result.details.outcome).toBe("held_not_said")
    expect(await repo.head()).toBe(head)
  }
})

test("the active message supplies the time, sender, original quote and id, even after input rewriting", async () => {
  // given
  const { context, repo } = await boundFixture()
  const commits: MemoryToolCommit[] = []
  const [tool] = createMemoryTools(() => context, { onCommit: (commit) => commits.push(commit) })
  const other = {
    type: "message",
    id: "m2",
    inputAttribution: "user",
    inputText: "Keep  the draft private",
    inputSender: { id: "external-1", label: "Reviewer" },
    message: { role: "user", timestamp, content: "rewritten" },
  }
  const input = { ...rule, except: ["published"], until: "2099-01-01", speaker: "person", sentAt: 0, messageId: "m3" }
  // when
  const result = await tool.execute("save", input, undefined, undefined, session([entry, other]))
  // then
  expect(result.details.outcome).toBe("admitted")
  const view = await readLedger(repo)
  expect(view.rows).toHaveLength(1)
  expect(decode(view.rows[0]?.text ?? "")).toEqual({
    text,
    about: rule.about,
    except: input.except,
    until: input.until,
    from: "Reviewer (external-1)",
  })
  const key = JSON.stringify(["m2", timestamp])
  expect(view.ops.find((op) => op.op === "source")).toMatchObject({
    speaker: "person:external-1",
    quote,
    key,
    t: timestamp,
  })
  expect(commits).toHaveLength(1)
  expect(commits[0]?.sha).toBe(await git(repo, ["rev-parse", "HEAD"]))
  expect(await git(repo, ["log", "-1", "--format=%B"])).toContain("Omo-Writer: memory-tool")
})

test("a fork and later extraction of the same message keep a single instruction", async () => {
  // given
  const { context, repo } = await boundFixture()
  const [tool] = createMemoryTools(() => context)
  await tool.execute("save", rule, undefined, undefined, session([entry]))
  const head = await repo.head()
  // when
  const repeat = await tool.execute("save", rule, undefined, undefined, session([entry], "fork"))
  const candidate = {
    action: "new",
    date: "2026-01-05",
    applies: "project",
    quote,
    text: "Do not share drafts",
    about: rule.about,
    source: { sessionId: "fork", messageId: entry.id },
  } as const
  const sentAt = new Date(timestamp).toISOString()
  const evidence = () => ({ origin: "person" as const, sentAt, text: entry.message.content })
  const agreements = [
    {
      candidate,
      evidence,
      onRefused() {
        throw Error("unexpected refusal")
      },
    },
  ]
  const replay = await applyFactsBatch(repo, { batchId: randomUUID(), records: [], agreements }, author)
  // then
  expect(repeat.details.outcome).toBe("repeated")
  expect(replay.outcome).toBe("no_facts")
  expect(await repo.head()).toBe(head)
  const view = await readLedger(repo)
  expect(view.rows).toMatchObject([{ n: 0 }])
  expect(view.ops.filter((op) => op.op === "new" || op.op === "again")).toHaveLength(1)
})

test("a missing subject opens one question and the answer can supply it", async () => {
  // given
  const { context, repo } = await boundFixture()
  const [tool] = createMemoryTools(() => context)
  // when
  for (const call of ["first", "retry"]) {
    const result = await tool.execute(call, { command: "rule", text, quote }, undefined, undefined, session([entry]))
    expect(result.details.outcome).toBe("held_no_target")
  }
  // then
  const view = await readLedger(repo)
  expect(view.ops.filter((op) => op.op === "refuse")).toMatchObject([{ why: "no_target" }])
  expect(view.rows).toHaveLength(0)
  expect((await tool.execute("answer", rule, undefined, undefined, session([entry]))).details.outcome).toBe("admitted")
})

test("a full list of personal rules refuses a learned one at the configured limit", async () => {
  // given
  const { context, repo } = await boundFixture()
  const [tool] = createMemoryTools(() => context, {
    resolveAgreements: () => ({ enabled: true, policy: { maxItems: 1, needsHumanThreshold: 3 } }),
  })
  await changeLedger(repo, author, (ops) =>
    decideCommand(ops, { op: "add", text: "Keep originals", scope: "project" }, timestamp - 1),
  )
  // when
  const result = await tool.execute("save", rule, undefined, undefined, session([entry]))
  // then
  expect(result.details.outcome).toBe("held_ledger_full")
  const view = await readLedger(repo)
  expect(view.rows).toMatchObject([{ text: "Keep originals" }])
  expect(view.ops.some((op) => op.op === "refuse")).toBe(true)
})

test("a correction and its replay retire only the rule the person replaced", async () => {
  // given
  const { context, repo } = await boundFixture()
  const [tool] = createMemoryTools(() => context)
  await tool.execute("first", rule, undefined, undefined, session([entry]))
  const [first] = (await readLedger(repo)).rows
  if (!first) throw Error("missing first rule")
  const next = "Share drafts for review"
  const ctx = session([
    entry,
    { ...entry, id: "m2", message: { ...entry.message, content: next, timestamp: timestamp + 1 } },
  ])
  const change = { ...rule, text: next, quote: next, replaces: first.id }
  // when
  const changed = await tool.execute("change", change, undefined, undefined, ctx)
  const head = await repo.head()
  const replay = await tool.execute("replay", { ...change, text: "Allow review of drafts" }, undefined, undefined, ctx)
  // then
  expect(changed.details.outcome).toBe("superseded")
  expect(replay.details.outcome).toBe("repeated")
  expect(await repo.head()).toBe(head)
  const view = await readLedger(repo)
  expect(view.retired).toMatchObject([{ id: first.id }])
  expect(view.rows).toHaveLength(1)
  expect(decode(view.rows[0]?.text ?? "").text).toBe(next)
})

test("no timestamp from the session means no admission, even with a supplied timestamp", async () => {
  // given
  const { context, repo } = await boundFixture()
  const [tool] = createMemoryTools(() => context)
  const args = { ...rule, sentAt: new Date(timestamp).toISOString() }
  // when
  const ctx = session([{ ...entry, message: { role: "user", content: quote } }])
  const result = await tool.execute("save", args, undefined, undefined, ctx)
  // then
  expect(result.details.outcome).toBe("held_unknown_speaker")
  expect((await readLedger(repo)).rows).toHaveLength(0)
})

test.each(["no", "task", "rule"])("a later answer by the speaker closes the exact hold, %s", async (mode) => {
  const decline = mode === "no"
  // given
  const { context, repo } = await boundFixture()
  const [tool] = createMemoryTools(() => context, { now: () => timestamp + 3 })
  await tool.execute("hold", { command: "rule", text, quote }, undefined, undefined, session([entry]))
  const question = (await readLedger(repo)).refused[0]?.id
  if (!question) throw Error("missing refusal")
  await changeLedger(repo, author, (ops) => {
    const batch = pickAgreementQuestions(ops, 3, timestamp + 1)
    if (!batch) throw Error("missing question")
    return { outcome: "ignored", ops: [batch.line] }
  })
  const reply = {
    ...entry,
    id: "m2",
    message: {
      ...entry.message,
      timestamp: timestamp + 2,
      content: decline ? "No" : mode === "task" ? "Just this time" : "For private drafts",
    },
  }
  const answer = {
    command: "rule" as const,
    question,
    decline,
    quote: reply.message.content,
    ...(decline ? {} : mode === "task" ? { until: "task" } : { text: "Restrict sharing", about: "private drafts" }),
  }
  // when
  const wrong = await tool.execute(
    "foreign",
    answer,
    undefined,
    undefined,
    session([entry, { ...reply, inputSender: { id: "other" } }]),
  )
  expect(wrong.details.outcome).toBe("held_other_speaker")
  const missing = await tool.execute("silent", answer, undefined, undefined, session([entry]))
  expect(missing.details.outcome).toBe("held_not_said")
  const stale = await tool.execute(
    "stale",
    answer,
    undefined,
    undefined,
    session([
      entry,
      reply,
      { ...entry, id: "m3", message: { ...entry.message, timestamp: timestamp + 3, content: "New task" } },
    ]),
  )
  expect(stale.details.outcome).toBe("held_not_said")
  expect((await readLedger(repo)).refused).toHaveLength(1)
  const result = await tool.execute("answer", answer, undefined, undefined, session([entry, reply]))
  // then
  expect(result.details.outcome).toBe(mode !== "rule" ? "declined" : "admitted")
  const view = await readLedger(repo)
  expect(view.refused).toHaveLength(0)
  expect(view.ops.filter((op) => op.op === "answer")).toMatchObject([
    { id: question, result: mode !== "rule" ? "no" : "rule", quote: reply.message.content },
  ])
  expect(view.rows.map((row) => decode(row.text).about)).toEqual(mode !== "rule" ? [] : ["private drafts"])
})

test("the rule command reports an existing agreement when nothing is saved", async () => {
  // given
  const { context, repo } = await boundFixture()
  const [tool] = createMemoryTools(() => context)
  await changeLedger(repo, author, (ops) =>
    decideCommand(ops, { op: "add", text: text + ' [about "drafts"]', scope: "global" }, timestamp - 1),
  )
  const head = await repo.head()
  // when
  const reply = await tool.execute("save", rule, undefined, undefined, session([entry]))
  // then
  expect(await repo.head()).toBe(head)
  expect(reply.details.message).toContain("already in force")
})

test.each([
  ["reports, drafts", "drafts, reports", { except: ["audits"] }],
  ["reports, drafts", "drafts, reports", { until: "2099-04-01" }],
  ["reports", "reports.", { except: ["audits"] }],
  ["reports", "reports.", { until: "2099-04-01" }],
] as const)(
  "when %s becomes %s without %p the rule command asks before changing what applies",
  async (before, about, limits) => {
    // given
    const { context, repo } = await boundFixture()
    const [tool] = createMemoryTools(() => context)
    const text = encode({ text: "Label", about: before, ...limits })
    await changeLedger(repo, author, (ops) => decideCommand(ops, { op: "add", text, scope: "project" }, timestamp - 1))
    const quote =
      before === "reports"
        ? "Remember to keep labeling reports as before."
        : "Remember to keep labeling drafts and reports as before."
    const branch = session([{ ...entry, message: { ...entry.message, content: quote } }])
    // when
    const reply = await tool.execute("save", { ...rule, text: "Label", about, quote }, undefined, undefined, branch)
    // then
    expect(reply.details.outcome).toBe("held_conflict")
    expect((await readLedger(repo)).rows).toMatchObject([{ text }])
  },
)

test.each([
  [
    "London, York",
    "New London and New York",
    "Remember to flag New London and New York too.",
    "London, York, New London and New York",
  ],
  ["York", "New York", "Flag New York too.", "York, New York"],
  ["York", "London", "Keep flagging York and add London.", "York, London"],
  ["York", "London", "Keep flagging York. Only London needs a new flag.", "York, London"],
  ["York", "London", "Flag London, not York.", "London"],
  ["York", "London", "For York and London, flag only London.", "London"],
  ["York", "London", "Flag not only London but York too.", "York, London"],
  ["York, Leeds", "London", "Flag London instead of York.", "Leeds, London"],
  ["York", "New York", "Flag New York instead of York.", "New York"],
  ["London, York", "New York", "Flag New York instead of York and London.", "New York"],
] as const)("changing %s to %s with %s only drops a place named separately", async (before, about, quote, expected) => {
  // given
  const { context, repo } = await boundFixture()
  const [tool] = createMemoryTools(() => context)
  const original = "Always flag " + before + "."
  const start = { ...entry, message: { ...entry.message, content: original } }
  await tool.execute(
    "first",
    { ...rule, text: "Flag", quote: original, about: before },
    undefined,
    undefined,
    session([start]),
  )
  const [first] = (await readLedger(repo)).rows
  if (!first) throw Error("Missing first rule")
  const ctx = session([
    start,
    { ...entry, id: "m2", message: { ...entry.message, content: quote, timestamp: timestamp + 1 } },
  ])
  // when
  await tool.execute("change", { ...rule, text: "Flag", quote, about, replaces: first.id }, undefined, undefined, ctx)
  // then
  expect((await readLedger(repo)).rows.map((r) => decode(r.text).about)).toEqual([expected])
})
