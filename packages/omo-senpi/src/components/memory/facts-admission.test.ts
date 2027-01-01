import { expect, test } from "bun:test"
import { appendFile, readFile } from "node:fs/promises"
import { join } from "node:path"
import {
  AGREEMENTS_LOG_PATH,
  GitMemoryRepo,
  changeLedger,
  decideCommand,
  decideMessage,
  decode,
  line,
  projectTranscriptEntries,
  readLedger,
  type FactsPayload,
  type TranscriptEntry,
} from "@oh-my-opencode/memory-core"
import {
  candidates,
  caseId,
  evidenceFor,
  expandMessages,
  initialOps,
} from "../../../../memory-core/src/agreements/__fixtures__/rule-case-candidates"
import cases from "../../../../memory-core/src/agreements/__fixtures__/rule-cases.json"
import { FACTS_AGREEMENTS_FILENAME, FACTS_AGREEMENT_TOOL_NAME } from "./facts-agreements"
import type { FactsAgreementTool } from "./facts-agreement-tool"
import { FactsExtractorRunner, fixture, onlyRunDir, runnerOptions } from "./facts-runner.test-support"

type Script = (tool: FactsAgreementTool, payload: FactsPayload) => Promise<void>

async function extractor(
  script: Script,
  rules: (typeof cases)[number]["existingRules"] = [],
  confirm?: (quote: string, quotes?: string[]) => string | Promise<string>,
) {
  const { root, identity, queue } = await fixture()
  const repo = new GitMemoryRepo({ dir: identity.paths.repo, agentId: identity.id })
  const { ops, ids } = initialOps(rules)
  await repo.init({ seedFiles: [{ relativePath: AGREEMENTS_LOG_PATH, content: ops.map(line).join("\n") + "\n" }] })
  const options = runnerOptions(root, identity, queue, "empty")
  const createRunner = () => {
    const runner = options.createRunner?.({})
    if (!runner) throw Error("Missing scripted runner")
    return {
      ...runner,
      start: async (spec: Parameters<typeof runner.start>[0]) => {
        const tool = (spec.memberScopedTools as readonly FactsAgreementTool[]).find(
          (t) => t.name === FACTS_AGREEMENT_TOOL_NAME,
        )
        if (tool) await script(tool, JSON.parse(spec.prompt))
        const handle = await runner.start(spec)
        if (!confirm || spec.toolAllowlist?.length) return handle
        const { quote, quotes } = JSON.parse(spec.prompt).proposal
        const finalResponse = await confirm(quote, quotes)
        return { ...handle, waitForIdle: async () => ({ status: "completed" as const, finalResponse }) }
      },
    }
  }
  const enqueue = (sessionId: string, entries: TranscriptEntry[]) =>
    queue.enqueue({ identity: identity.id, sessionId, conversationId: sessionId, entries })
  return { repo, ids, identity, enqueue, options: { ...options, createRunner } }
}

for (const scenario of cases) {
  test(`#given ${scenario.id} #when the extractor calls the tool #then the parent commits only the supported rules`, async () => {
    // given
    const messages = expandMessages(scenario.messages)
    let requiresQuote = false
    const answers = new Map<string, string>()
    const { options, ids, enqueue, repo } = await extractor(async (tool, payload) => {
      requiresQuote = tool.parameters.required?.includes("quote") === true
      for (const entry of payload.entries)
        for (const row of entry.entries) {
          const message = messages.find((m) => m.messageId === row.source_message_id)
          const proposal = message && candidates[message.id]
          if (!message || !proposal) continue
          const { id, replaces, conflictsWith, aboutMessageId, except, ...fields } = proposal
          const reply = await tool.execute(message.messageId, {
            ...fields,
            ...(id && { id: ids.get(id) }),
            ...(replaces && { replaces: ids.get(replaces) }),
            ...(conflictsWith && { conflicts_with: ids.get(conflictsWith) }),
            ...(aboutMessageId && { about_message_id: aboutMessageId }),
            ...(except && { except: [...except] }),
            date: payload.today,
            source: { sessionId: entry.sessionId, messageId: message.messageId },
            quote: message.text,
          })
          const answer = reply.content[0]
          if (answer?.type !== "text") throw Error("No answer")
          answers.set(message.messageId, answer.text)
          const assigned = answer.text.match(/\b[0-9a-f]{10}\b/)?.[0]
          if (assigned && proposal.text) ids.set(caseId(proposal.text, proposal.about), assigned)
        }
    }, scenario.existingRules)
    await enqueue(
      scenario.id,
      messages.flatMap((message) => {
        const { origin, sender } = evidenceFor(message)
        const { messageId, sentAt, text } = message
        return projectTranscriptEntries(
          message.origin === "assistant"
            ? { kind: "assistant", messageId, textBlocks: [text] }
            : { kind: "user", origin, ...(sender && { sender }), messageId, text, sent_at: sentAt },
          sentAt,
        )
      }),
    )

    // when
    const result = await new FactsExtractorRunner(options).launchPending()

    // then
    expect(["committed", "no_facts"]).toContain(result.status)
    const { ops, rows } = await readLedger(repo)
    for (const message of messages) {
      const expected: ((typeof scenario.expected)[number] & { exceptions?: string[]; speaker?: string }) | undefined =
        scenario.expected.find((e) => e.messageId === message.id)
      if (!expected) continue
      const answer = answers.get(message.messageId)
      const events = ops.filter((op) => "key" in op && op.key.includes('"' + message.messageId + '"'))
      if (expected.outcome === "no_candidate") expect(answer).toBeUndefined()
      else if (expected.outcome === "held_task_only" || expected.outcome === "held_not_person") {
        expect(answer).toMatch(expected.outcome === "held_task_only" ? /task/i : /program|agent/i)
        expect(events).toEqual([])
      } else if (expected.outcome.startsWith("held_")) {
        expect(answer).toMatch(/ask/i)
        expect(events).toMatchObject([{ op: "refuse", why: expected.outcome.slice(5) }])
      } else {
        const repeat = expected.outcome === "restated"
        // The tool knows only the starting ledger. The writer resolves ids from earlier turns.
        if (message.id === "R5-2") expect(answer).toMatch(/kept/i)
        else expect(answer).toMatch(repeat ? /repeat/i : expected.outcome === "superseded" ? /replac/i : /kept/i)
        const rule = events.find((op) => op.op === "new" || op.op === "again")
        if (!rule || (rule.op !== "new" && rule.op !== "again")) throw Error("No rule for " + message.messageId)
        expect(rule.op).toBe(repeat ? "again" : "new")
        const fields = decode(rule.text)
        for (const word of expected.aboutIncludes) expect(fields.about).toContain(word)
        if ("exceptions" in expected) expect(fields.except).toEqual(expected.exceptions)
        if ("speaker" in expected) expect(fields.from).toBe(expected.speaker)
        expect(events).toContainEqual(expect.objectContaining({ op: "source", quote: message.text }))
      }
    }
    expect(requiresQuote).toBe(true)
    expect(rows).toHaveLength(
      scenario.activeCount ??
        scenario.existingRules.length + scenario.expected.filter((e) => e.outcome === "admitted").length,
    )
    if (scenario.brokenCount !== undefined) expect(rows.reduce((n, row) => n + row.n, 0)).toBe(scenario.brokenCount)
  })
}

const day = "2026-12-01"
const sent_at = day + "T12:30:00Z"
const quote = "You skipped the review again."
const source = { sessionId: "first", messageId: "report" }
const report = projectTranscriptEntries(
  { kind: "user", messageId: "report", origin: "person", text: quote, sent_at },
  sent_at,
)

test("#given a wrong quote #when corrected once #then only the exact quote counts and a fork cannot count it again", async () => {
  // given
  const answers: string[] = []
  const { repo, enqueue, options, identity, ids } = await extractor(
    async (tool, payload) => {
      const row = payload.entries.find((e) => e.entries.some((m) => m.source_message_id === "report"))
      if (!row) throw Error("No report")
      const call = {
        action: "broken",
        date: day,
        source: { ...source, sessionId: row.sessionId },
        id: [...ids.values()][0],
      } as const
      for (const text of ["No review needed", quote]) {
        const answer = await tool.execute(text, { ...call, quote: text })
        answers.push(JSON.stringify(answer.content))
      }
    },
    [{ id: "seed", text: "Review first", about: "code", speaker: "Owner" }],
  )
  await enqueue("first", report)
  // when
  const interrupted = new FactsExtractorRunner({
    ...options,
    withWriterLock: async () => {
      throw Object.assign(Error("stopped before the commit"), { waiting: true })
    },
  })
  await expect(interrupted.launchPending()).rejects.toThrow("stopped before the commit")
  const file = join(await onlyRunDir(identity), FACTS_AGREEMENTS_FILENAME)
  const proposal = JSON.parse(await readFile(file, "utf8"))
  expect(proposal).toEqual({ action: "broken", id: [...ids.values()][0], source, date: day, quote })
  expect(answers[0]).toMatch(/quote/i)
  expect(answers[1]).toMatch(/breach|broken/i)
  await new FactsExtractorRunner(options).reconcilePending()
  expect((await readLedger(repo)).rows[0]?.n).toBe(1)
  await enqueue("fork", report)
  const result = await new FactsExtractorRunner(options).launchPending()
  // then
  expect(result.status).toBe("no_facts")
  const { rows, ops } = await readLedger(repo)
  expect(rows[0]?.n).toBe(1)
  expect(ops.filter((op) => op.op === "source")).toMatchObject([{ quote, t: Date.parse(sent_at) }])
})

test("#given a completed extraction #when a restart finds extra proposals #then only the parent's evidence counts", async () => {
  // given
  const rule = {
    action: "new",
    applies: "global",
    text: "Review first",
    about: "code",
    quote,
    source,
    date: day,
  } as const
  const { options, repo, identity, enqueue } = await extractor(async (tool) => {
    await tool.execute("review", rule)
  })
  const entries = projectTranscriptEntries(
    { kind: "user", origin: "agent", messageId: "bot", text: quote, sent_at },
    sent_at,
  )
  await enqueue("first", [...report, ...entries])
  const interrupted = new FactsExtractorRunner({
    ...options,
    withWriterLock: async () => {
      throw Object.assign(Error("stopped"), { waiting: true })
    },
  })
  await expect(interrupted.launchPending()).rejects.toThrow("stopped")
  const file = join(await onlyRunDir(identity), FACTS_AGREEMENTS_FILENAME)
  for (const extra of [
    { text: "Unchecked", about: "another subject" },
    { text: "From a program", source: { ...source, messageId: "bot" } },
    { text: "Forged", source: { ...source, messageId: "bot", origin: "person", sentAt: sent_at } },
    { text: "Wrong quote", quote: "Skip this" },
    { text: "Old shape", quote: undefined, about: undefined },
  ])
    await appendFile(file, JSON.stringify({ ...rule, ...extra }) + "\n")
  // when
  await new FactsExtractorRunner(options).reconcilePending()
  // then
  expect((await readLedger(repo)).rows.map((row) => row.text)).toEqual(['Review first [about "code"]'])
})

test("#given a previous question #when the answer names it #then the question supplies the subject only", async () => {
  // given
  const question = "Review every patch?"
  const answers: string[] = []
  const { options, repo, enqueue } = await extractor(async (tool, payload) => {
    if (!payload.entries.some((e) => e.entries.some((row) => row.source_message_id === "yes"))) return
    const params = {
      action: "new",
      date: day,
      applies: "global",
      text: "Review every patch",
      about: "patches",
    } as const
    for (const call of [
      { source: { ...source, messageId: "ask" }, quote: question },
      { source: { ...source, messageId: "yes" }, quote: "Yes", about_message_id: "not-in-this-run" },
      { source: { ...source, messageId: "yes" }, quote: "Yes", about_message_id: "ask" },
    ]) {
      const reply = await tool.execute(call.quote, { ...params, ...call })
      answers.push(JSON.stringify(reply.content))
    }
  })
  const lead = projectTranscriptEntries({ kind: "assistant", messageId: "ask", textBlocks: [question] }, sent_at)
  await enqueue("first", lead)
  await new FactsExtractorRunner(options).launchPending()
  await enqueue("first", [
    ...lead,
    ...projectTranscriptEntries(
      {
        kind: "user",
        messageId: "yes",
        previous_message_id: "ask",
        origin: "person",
        text: "Yes",
        sent_at,
      },
      sent_at,
    ),
  ])
  // when
  const result = await new FactsExtractorRunner(options).launchPending()
  // then
  expect(result.status).toBe("committed")
  expect(answers[0]).toMatch(/quote|not said|source/i)
  expect(answers[1]).toMatch(/ask/i)
  expect(answers[2]).toMatch(/kept/i)
  const { ops } = await readLedger(repo)
  expect(ops.filter((op) => op.op === "refuse")).toEqual([])
  expect(ops.filter((op) => op.op === "source")).toMatchObject([{ quote: "Yes" }])
})

test("#given a rule with an exception and an end #when it changes #then widening it or reviving it needs an answer", async () => {
  // given
  const replies: string[] = []
  const limits = { except: ["payments"], until: "2099-01-02" }
  const words = [
    "Review once except payments until 2099-01-02",
    "Review twice",
    "Review twice with the same limits",
    "Review once",
  ]
  const { options, repo, enqueue } = await extractor(async (tool) => {
    const fields = { date: day, action: "new", applies: "global", about: "code" } as const
    const cite = (index: number) => {
      const quote = words[index]
      if (!quote) throw Error("Missing quote")
      return { quote, source: { ...source, messageId: String(index) } }
    }
    const call = async (args: Parameters<FactsAgreementTool["execute"]>[1]) => {
      const reply = await tool.execute(args.source.messageId, args)
      const answer = JSON.stringify(reply.content)
      replies.push(answer)
      return answer.match(/\b[0-9a-f]{10}\b/)?.[0]
    }
    const id = await call({ ...fields, ...cite(0), ...limits, text: "Review once" })
    if (!id) throw Error("Missing id")
    const change = { ...fields, replaces: id, text: "Review twice" }
    await call({ ...change, ...cite(1) })
    await call({ ...change, ...cite(2), ...limits })
    await call({ action: "restate", id, date: day, ...cite(3) })
  })
  await enqueue(
    "first",
    words.flatMap((text, i) =>
      projectTranscriptEntries(
        {
          kind: "user",
          messageId: String(i),
          origin: "person",
          text,
          sent_at: new Date(Date.parse(sent_at) + i * 1000).toISOString(),
        },
        sent_at,
      ),
    ),
  )
  // when
  const result = await new FactsExtractorRunner(options).launchPending()
  // then
  expect(result.status).toBe("committed")
  expect(replies[1]).toMatch(/ask/i)
  expect(replies[2]).toMatch(/replaced/i)
  expect(replies[3]).toMatch(/repeat/i)
  const { rows, ops } = await readLedger(repo)
  expect(rows.map((row) => decode(row.text))).toEqual([{ ...limits, about: "code", text: "Review twice" }])
  expect(ops.filter((op) => op.op === "refuse").map((op) => op.why)).toEqual(["conflict", "conflict"])
})

test("#given a rule and a breach #when the person adds the rule before restart #then the breach follows their rule", async () => {
  // given
  const text = "Review first"
  let provisional: string | undefined
  const { options, identity, enqueue, repo } = await extractor(async (tool) => {
    const reply = await tool.execute("first", {
      action: "new",
      applies: "global",
      date: day,
      text,
      about: "reviews",
      quote: text,
      source: { ...source, messageId: "rule" },
    })
    provisional = JSON.stringify(reply.content).match(/[0-9a-f]{10}/)?.[0]
    await tool.execute("second", {
      action: "broken",
      id: provisional,
      date: day,
      source,
      quote: "You forgot the review",
    })
  })
  await enqueue(
    "first",
    [text, "You forgot the review"].flatMap((words, i) =>
      projectTranscriptEntries(
        {
          kind: "user",
          origin: "person",
          text: words,
          messageId: i ? "report" : "rule",
          sent_at: new Date(Date.parse(sent_at) + i * 2000).toISOString(),
        },
        sent_at,
      ),
    ),
  )
  const stopped = new FactsExtractorRunner({
    ...options,
    withWriterLock: async () => {
      throw Object.assign(Error("stopped before the commit"), { waiting: true })
    },
  })
  await expect(stopped.launchPending()).rejects.toThrow("stopped before the commit")
  // when
  await changeLedger(repo, { authorName: "test", agentId: identity.id }, (ops) =>
    decideCommand(
      ops,
      { op: "add", scope: "global", text: 'Review first [about "reviews"]' },
      Date.parse(sent_at) + 1000,
    ),
  )
  await new FactsExtractorRunner(options).reconcilePending()
  // then
  const { rows, ops } = await readLedger(repo)
  expect(provisional).toBeDefined()
  expect(rows[0]?.id).not.toBe(provisional)
  expect(rows).toMatchObject([{ by: "human", n: 1 }])
  expect(ops.filter((op) => op.op === "breach")).toMatchObject([{ id: rows[0]?.id }])
})

test.each([32, 33, 16384, 16385])(
  "#given a proposal file of size %i #when reopened #then the writer enforces the tool limits",
  async (size) => {
    // given
    const { options, repo, identity, enqueue } = await extractor(async (tool) => {
      await tool.execute("review", {
        action: "new",
        applies: "global",
        date: day,
        text: "Review first",
        about: "code",
        quote,
        source,
      })
    })
    await enqueue("first", report)
    const stopped = new FactsExtractorRunner({
      ...options,
      withWriterLock: async () => {
        throw Object.assign(Error("interrupted"), { waiting: true })
      },
    })
    await expect(stopped.launchPending()).rejects.toThrow("interrupted")
    const file = join(await onlyRunDir(identity), FACTS_AGREEMENTS_FILENAME)
    const first = await readFile(file, "utf8")
    await appendFile(file, size < 100 ? first.repeat(size - 1) : " ".repeat(size - Buffer.byteLength(first)))
    // when
    await new FactsExtractorRunner(options).reconcilePending()
    // then
    expect((await readLedger(repo)).rows).toHaveLength(size === 32 || size === 16384 ? 1 : 0)
  },
)

test("#given R5 #when the extractor corrects the id and extends each area #then the writer keeps one instruction word for word", async () => {
  // given
  const text = "Always  use IMAGES!"
  const areas = ["reports", "messaging", "monitoring", "everywhere"]
  const replies: string[] = []
  const { repo, enqueue, options } = await extractor(async (tool) => {
    let id: string | undefined
    for (const [index, about] of areas.entries()) {
      const source = { sessionId: "R5", messageId: String(index) }
      const common = { source, date: day, quote: text + " " + about, about }
      if (index === 1) {
        const wrong = await tool.execute("wrong", { ...common, action: "extend", id: "0000000000" })
        replies.push(JSON.stringify(wrong.content))
      }
      const response = await tool.execute(
        String(index),
        index === 0 ? { ...common, action: "new", text, applies: "global" } : { ...common, action: "extend", id },
      )
      const answer = JSON.stringify(response.content)
      replies.push(answer)
      id = answer.match(/\b[0-9a-f]{10}\b/)?.[0]
    }
  })
  await enqueue(
    "R5",
    areas.flatMap((area, i) => {
      const time = new Date(Date.parse(sent_at) + i * 1000).toISOString()
      return projectTranscriptEntries(
        { kind: "user", origin: "person", text: text + " " + area, messageId: String(i), sent_at: time },
        time,
      )
    }),
  )

  // when
  await new FactsExtractorRunner(options).launchPending()
  const { rows, ops } = await readLedger(repo)

  // then
  expect(replies[1]).toMatch(/existing.*id/i)
  expect(replies.slice(2)).toEqual(Array(3).fill(expect.stringMatching(/replaced/i)))
  expect(ops.flatMap((op) => (op.op === "new" ? [decode(op.text)] : []))).toEqual([
    { text, about: "reports" },
    { text, about: "reports, messaging" },
    { text, about: "reports, messaging, monitoring" },
    { text },
  ])
  expect(rows).toMatchObject([{ text, scope: "global" }])
  expect(ops.filter((op) => op.op === "retire")).toHaveLength(3)
})

test("two places for one new rule in a message supply one check with both quotes", async () => {
  // given
  const quotes = ["Use tabs in scripts today.", "Always use tabs in scripts."]
  const checks: string[][] = []
  const { options, enqueue, repo } = await extractor(
    async (tool) => {
      for (const quote of quotes)
        await tool.execute(quote, {
          action: "new",
          date: day,
          source: { sessionId: "s", messageId: "one" },
          quote,
          applies: "project",
          text: "Use tabs",
          about: "scripts",
        })
    },
    [],
    (quote, places) => {
      checks.push(places ?? [quote])
      return JSON.stringify({ holds_again: "yes", words: quotes[1], matter: "scripts" })
    },
  )
  await enqueue(
    "s",
    projectTranscriptEntries(
      { kind: "user", origin: "person", messageId: "one", text: quotes.join(" "), sent_at },
      sent_at,
    ),
  )
  // when
  await new FactsExtractorRunner(options).launchPending()
  const { rows, ops } = await readLedger(repo)
  // then
  expect(checks).toEqual([quotes])
  expect(rows.map((row) => decode(row.text))).toEqual([{ text: "Use tabs", about: "scripts" }])
  expect(ops.flatMap((op) => (op.op === "source" ? [op.quote] : []))).toEqual(quotes)
})

test.each([
  ["new", "no", "original"],
  ["extend", "no", "original"],
  ["extend", "yes", "original"],
  ["extend", "no", "returned"],
  ["extend", "yes", "returned"],
] as const)(
  "#given an unchecked %s #when the first check says %s #then the second proposal works with the %s id",
  async (action, vote, target) => {
    // given
    const extend = action === "extend"
    const first =
      vote === "yes"
        ? "Always label drafts too."
        : extend
          ? "Use labels on drafts today only."
          : "Use tabs in scripts today."
    const second = extend ? "Always label archives too." : "Always use tabs in scripts."
    const checks: string[] = []
    const { options, enqueue, repo, ids } = await extractor(
      async (tool) => {
        let id = ids.get(caseId("Label", "reports"))
        for (const quote of [first, second]) {
          const source = { sessionId: "s", messageId: quote }
          const reply = await tool.execute(
            quote,
            extend
              ? {
                  action,
                  date: day,
                  source,
                  quote,
                  id,
                  about: quote === first ? "drafts" : "archives",
                }
              : { action, date: day, source, quote, applies: "project", text: "Use tabs", about: "scripts" },
          )
          if (quote === first && target === "returned") {
            const answer = reply.content[0]
            id = answer?.type === "text" ? answer.text.match(/\b[0-9a-f]{10}\b/)?.[0] : undefined
            if (!id) throw Error("Missing provisional rule id")
          }
        }
      },
      extend ? [{ id: "seed", text: "Label", about: "reports", speaker: "Owner" }] : [],
      (quote) => {
        checks.push(quote)
        return JSON.stringify({
          holds_again: quote === first ? vote : "yes",
          words: quote,
          matter: extend ? (quote === first ? "drafts" : "archives") : "scripts",
        })
      },
    )
    await enqueue(
      "s",
      [first, second].flatMap((text, i) => {
        const time = new Date(Date.parse(sent_at) + i * 1000).toISOString()
        return projectTranscriptEntries({ kind: "user", origin: "person", messageId: text, text, sent_at: time }, time)
      }),
    )
    // when
    const result = await new FactsExtractorRunner(options).launchPending()
    // then
    expect(checks).toEqual([first, second])
    expect(result.status).toBe("committed")
    expect((await readLedger(repo)).rows.map((row) => decode(row.text))).toEqual([
      extend
        ? { text: "Label", about: vote === "yes" ? "reports, drafts, archives" : "reports, archives" }
        : { text: "Use tabs", about: "scripts" },
    ])
  },
)

test.each(["global", "project", "joined", "joined reversed", "same global", "changed scope", "same project"] as const)(
  "#given an extension with a provisional project id #when a %s rule arrives during the check #then the writer never widens the project",
  async (history) => {
    // given
    const words = ["In this project always label reports.", "In this project always label archives too."] as const
    const start = Date.parse(day + "T00:00:00Z")
    const joined = history.startsWith("joined")
    const text = joined ? "Tag" : "Label"
    const global = history !== "project" && history !== "same project"
    const cite = (i: 0 | 1) => ({ date: day, source: { sessionId: "s", messageId: "m" + i }, quote: words[i] })
    const { options, enqueue, identity, repo } = await extractor(
      async (tool) => {
        const first = await tool.execute("1", {
          action: "new",
          text: "Label",
          about: "reports",
          applies: "project",
          ...cite(0),
        })
        const id = JSON.stringify(first.content).match(/[0-9a-f]{10}/)?.[0]
        if (!id) throw Error("Expected a provisional id")
        await tool.execute("2", { action: "extend", id, about: "archives", ...cite(1) })
      },
      [],
      async (quote) => {
        if (quote === words[1])
          await changeLedger(repo, { authorName: "test", agentId: identity.id }, (ops) => {
            const message = (scope: "global" | "project", messageId: string, at: number, quote: string, before = ops) =>
              decideMessage(
                before,
                {
                  op: "instruction",
                  text: text + ' [about "reports"]',
                  scope,
                  source: { sessionId: "s", messageId },
                  sentAt: at,
                  speaker: "person",
                  quote,
                },
                { threshold: 3, limit: 128 },
              )
            const same = message(history === "same global" ? "global" : "project", "m0", start, words[0])
            if (history.startsWith("same")) return same
            if (history === "changed scope") {
              const changed = message(
                "global",
                "change",
                start + 500,
                "Always label reports in every project.",
                same.ops,
              )
              return { ...same, ops: [...same.ops, ...changed.ops] }
            }
            const other = message(
              global ? "global" : "project",
              "h",
              start - 1000,
              "Always " + text.toLowerCase() + " reports.",
            )
            if (!joined) return other
            return { ...same, ops: history === "joined" ? [...same.ops, ...other.ops] : [...other.ops, ...same.ops] }
          })
        return JSON.stringify({ holds_again: "yes", words: quote, matter: quote === words[1] ? "archives" : "reports" })
      },
    )
    await enqueue(
      "s",
      words.flatMap((text, i) => {
        const time = new Date(start + i * 1000).toISOString()
        return projectTranscriptEntries(
          { kind: "user", origin: "person", messageId: "m" + i, text, sent_at: time },
          time,
        )
      }),
    )
    // when
    const result = await new FactsExtractorRunner(options).launchPending()
    // then
    // A project-only request cannot reaffirm the global rule that arrived during confirmation.
    expect(result.status).toBe(global ? "no_facts" : "committed")
    const { rows, retired, ops } = await readLedger(repo)
    if (history === "global") expect(ops.filter((op) => op.op === "again")).toEqual([])
    if (joined) expect(rows[0]?.ids).toHaveLength(2)
    if (global) expect(retired).toHaveLength(0)
    expect(rows.map((r) => ({ scope: r.scope, about: decode(r.text).about }))).toEqual([
      { scope: global ? "global" : "project", about: global ? "reports" : "reports, archives" },
    ])
  },
)

test("#given a project id in the payload #when its scope changes during confirmation #then the writer leaves the global rule alone", async () => {
  // given
  const quote = "In this project always label archives too."
  const { options, repo, ids, identity, enqueue } = await extractor(
    async (tool) => {
      await tool.execute("extend", {
        action: "extend",
        date: day,
        source: { sessionId: "s", messageId: "m" },
        quote,
        id: ids.get(caseId("Label", "reports")),
        about: "archives",
      })
    },
    [{ id: "seed", text: "Label", about: "reports", speaker: "Owner" }],
    async () => {
      await changeLedger(repo, { authorName: "test", agentId: identity.id }, (ops) =>
        decideMessage(
          ops,
          {
            op: "instruction",
            text: 'Label [about "reports"]',
            scope: "global",
            source: { sessionId: "s", messageId: "earlier" },
            speaker: "person",
            quote: "Always label reports everywhere.",
            sentAt: Date.parse(sent_at) - 1000,
          },
          { threshold: 3, limit: 128 },
        ),
      )
      return JSON.stringify({ holds_again: "yes", words: quote, matter: "archives" })
    },
  )
  await enqueue(
    "s",
    projectTranscriptEntries({ kind: "user", origin: "person", messageId: "m", text: quote, sent_at }, sent_at),
  )
  // when
  const result = await new FactsExtractorRunner(options).launchPending()
  // then
  const { rows, retired } = await readLedger(repo)
  expect(rows).toMatchObject([{ scope: "global", text: 'Label [about "reports"]' }])
  expect(retired).toHaveLength(0)
  expect(result.status).toBe("no_facts")
})
