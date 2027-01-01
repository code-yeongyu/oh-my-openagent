import { expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  DEFAULT_AGREEMENTS_POLICY as policy,
  encode,
  factsRecordsHash,
  line,
  parseAgreementProposalsJsonl,
  parseLog,
  previewAgreementRecords,
  projectAgreements,
  proposedId,
  type FactsPayload,
  type Op,
} from "@oh-my-opencode/memory-core"
import { checkAgreements } from "./facts-agreement-check"
import { createFactsAgreementTool, type FactsAgreementTool } from "./facts-agreement-tool"

const rules = [
  { id: "1111111111", scope: "global", text: "Label", about: "reports" },
  { id: "2222222222", scope: "project", text: "Label", about: "reports, drafts" },
  { id: "3333333333", scope: "project", text: "Label", about: "mail" },
  { id: "4444444444", scope: "global", text: "Sort", about: "mail" },
  { id: "5555555555", scope: "project", text: "Label", about: "mail, drafts" },
] as const
const ops: Op[] = rules.map(({ id, scope, text, about }) => ({
  op: "new",
  t: 1,
  key: id,
  id,
  scope,
  text: encode({ text, about }),
}))
const log = ops.map(line).join("\n") + "\n"
const capacity = { ops, policy, picture: undefined }
const date = "2026-12-01"
type Call = Parameters<FactsAgreementTool["execute"]>[1]
type Proposal = { call: Call; vote: "yes" | "no" | "unsure"; scope: "project" | "global" }

function proposal(
  i: number,
  rule: (typeof rules)[number],
  action: "extend" | "replace" | "repeat" | "hold",
  area: string,
  vote: Proposal["vote"],
): Proposal {
  const { id, text, scope, about } = rule
  const source = { sessionId: "s", messageId: String(i) }
  const replacement = text === "Label" ? "Sort" : "Label"
  const instruction = action === "replace" ? replacement : action === "hold" ? "Skip " + text : text
  const subject = action === "extend" ? area : about
  const quote = (scope === "project" ? "In this project " : "") + "always " + instruction + " " + subject + "."
  const base = { source, date, quote }
  const next = { ...base, action: "new", text: instruction, applies: scope, about } as const
  switch (action) {
    case "extend":
      return { call: { ...base, action, id, about: area }, vote, scope }
    case "replace":
      return { call: { ...next, replaces: id }, vote, scope }
    case "repeat":
      return { call: { ...base, action: "restate", id }, vote, scope }
    case "hold":
      return { call: { ...next, conflicts_with: id }, vote, scope }
  }
}

function batch(file: string, proposals: Proposal[], shared = false, atCommit = log) {
  const turns = shared ? [proposals.map(({ call }) => call.quote).join(" ")] : proposals.map(({ call }) => call.quote)

  const payload: FactsPayload = {
    version: 1,
    identity: "demo",
    today: date,
    knownPeople: [],
    primaryHuman: { slug: "human", aliases: [] },
    agreements: rules.map(({ id, text, scope, about }) => ({
      id,
      scope,
      text: encode({ text, about }),
      n: 0,
      by: "agent",
    })),
    entries: [
      {
        version: 1,
        identity: "demo",
        sessionId: "s",
        conversationId: "s",
        enqueuedAt: date + "T10:00:00Z",
        range: {
          start_message_id: "0",
          end_message_id: String(turns.length - 1),
          start_line: 0,
          end_snapshot_line: turns.length,
        },
        entries: turns.map((text, i) => {
          const time = date + "T09:00:0" + i + "Z"
          return {
            kind: "user",
            origin: "person",
            text,
            source_message_id: String(i),
            source_line_id: String(i),
            sent_at: time,
            captured_at: time,
          }
        }),
      },
    ],
  }
  return async (omit = new Set<number>()) => {
    writeFileSync(file, "")
    const tool = createFactsAgreementTool({ extractionPath: file, capacity, payload })
    for (const [i, { call }] of proposals.entries())
      if (!omit.has(i))
        await tool.execute(String(i), shared ? { ...call, source: { ...call.source, messageId: "0" } } : call)
    const raw = readFileSync(file, "utf8")
    const refused = new Set<number>()
    const asked: number[] = []
    const targets = new Map<number, string>()
    const { checks, unanswered } = await checkAgreements(raw, payload, capacity, async (prompt) => {
      const { proposal: call } = JSON.parse(prompt)
      const i = shared ? proposals.findIndex((p) => p.call.quote === call.quote) : Number(call.source.messageId)
      const item = proposals[i]
      if (!item) throw Error("Unknown source")
      asked.push(i)
      targets.set(i, call.id ?? call.replaces ?? call.conflicts_with)
      if (item.vote !== "yes") refused.add(i)
      return JSON.stringify({ holds_again: item.vote, words: call.quote, matter: call.quote })
    })
    const records = parseAgreementProposalsJsonl(raw, payload, () => {
      throw Error("Invalid proposal")
    }).flatMap((record) => {
      const check = checks[factsRecordsHash([], [record])]
      return check ? [{ ...record, check }] : []
    })
    const result = previewAgreementRecords({ picture: "", log: atCommit }, records, policy)
    return { log: result.images?.log ?? atCommit, asked, refused, unanswered, targets }
  }
}

async function withFile(run: (file: string) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "agreement-batch-"))
  try {
    await run(join(dir, "agreements.jsonl"))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test.each(["separate messages", "one message"] as const)(
  "#given a global extension reuses a project id in %s #when the first check says no #then archives stay in the project",
  (mode) =>
    withFile(async (file) => {
      // given
      const first = proposal(0, rules[0], "extend", "drafts", "no")
      first.call.quote = "Label drafts today only."
      const second = proposal(1, rules[1], "extend", "archives", "yes")
      second.call.quote = "In this project always label archives too."
      const run = batch(file, [first, second], mode === "one message")
      // when
      const both = await run()
      const alone = await run(new Set([0]))
      // then
      expect(both.asked).toEqual([0, 1])
      expect(both.targets.get(1)).toBe(rules[1].id)
      expect(both.log).toBe(alone.log)
      const { rows } = projectAgreements(parseLog(both.log).ops, { threshold: 3 })
      expect(rows).toContainEqual(
        expect.objectContaining({
          id: rules[0].id,
          scope: "global",
          text: encode({ text: "Label", about: "reports" }),
        }),
      )
      expect(rows).toContainEqual(
        expect.objectContaining({
          scope: "project",
          text: encode({ text: "Label", about: "reports, drafts, archives" }),
        }),
      )
    }),
)

test("#given a scope conflict is confirmed #when the same message retries it #then the question stays with the person", () =>
  withFile(async (file) => {
    // given
    const run = batch(
      file,
      [proposal(0, rules[0], "extend", "drafts", "yes"), proposal(1, rules[1], "extend", "archives", "yes")],
      true,
    )
    // when
    const result = await run()
    // then
    expect(result.asked).toEqual([0])
    const view = projectAgreements(parseLog(result.log).ops, { threshold: 3 })
    expect(view.refused.map((q) => q.why)).toEqual(["conflict"])
    expect(view.rows).toEqual(projectAgreements(ops, { threshold: 3 }).rows)
  }))

test("#given two project rules #when an extension matches the second and is refused #then the second id still names its own rule", () =>
  withFile(async (file) => {
    // given
    const run = batch(file, [
      proposal(0, rules[2], "extend", "drafts", "unsure"),
      proposal(1, rules[4], "extend", "archives", "yes"),
    ])
    // when
    const both = await run()
    const alone = await run(new Set([0]))
    // then
    expect(both.asked).toEqual([0, 1])
    expect(both.targets.get(1)).toBe(rules[4].id)
    expect(both.log).toBe(alone.log)
  }))

test("#given a live id matches the id a proposal would get #when the writer finds the proposal already there #then the live id still names its own rule", () => {
  // given
  const evidence = (_session: string, message: string) => ({
    origin: "person" as const,
    text: message,
    sentAt: date + (message === "Label mail" ? "T10:00:00Z" : "T10:01:00Z"),
  })
  const cite = (messageId: string) => ({ date, quote: messageId, source: { sessionId: "s", messageId } })
  const repeat = { action: "new", applies: "project", text: "Label", about: "mail", ...cite("Label mail") } as const
  const id = proposedId(repeat, evidence)
  if (!id) throw Error("Missing proposed id")
  const before = log.replaceAll(rules[0].id, id)
  const change = { action: "extend", id, about: "archives", ...cite("Label archives") } as const
  // when
  const result = previewAgreementRecords(
    { picture: "", log: before },
    [repeat, change].map((candidate) => ({
      candidate,
      evidence,
      onRefused() {
        throw Error("Unexpected refusal")
      },
    })),
    policy,
  )
  // then
  const { rows } = projectAgreements(parseLog(result.images?.log ?? before).ops, { threshold: 3 })
  expect(rows).toContainEqual(
    expect.objectContaining({ scope: "global", text: encode({ text: "Label", about: "reports, archives" }) }),
  )
  expect(rows).toContainEqual(
    expect.objectContaining({ id: rules[2].id, scope: "project", text: encode({ text: "Label", about: "mail" }) }),
  )
})

function randomBatch(seed: number) {
  let state = seed
  const pick = <T>(items: readonly T[]): T => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    const value = items[Math.floor((state / 2 ** 32) * items.length)]
    if (value === undefined) throw Error("Missing choice")
    return value
  }
  const proposals = Array.from({ length: pick([2, 3, 4]) }, (_, i) =>
    proposal(
      i,
      pick(rules),
      pick(["extend", "extend", "replace", "repeat", "hold"] as const),
      pick(["drafts", "reports", "mail", "archives", "everywhere"]),
      pick(["yes", "no", "unsure"] as const),
    ),
  )
  const intervening: Op = {
    op: "new",
    id: "6666666666",
    key: "earlier",
    t: 1,
    text: pick(['Sort [about "reports"]', 'Label [about "reports, archives"]', 'Label [about "mail, reports"]']),
    scope: pick(["global", "project"] as const),
  }
  return { proposals, atCommit: pick([log, log + line(intervening) + "\n"]) }
}

test.each(Array.from({ length: 200 }, (_, i) => 100 * i))(
  "#given existing ids in 100 batches from seed %i #when refusals are omitted #then every remaining result and scope stays the same",
  (start) =>
    withFile(async (file) => {
      for (let seed = start; seed < start + 100; seed++) {
        // given
        const { proposals, atCommit } = randomBatch(seed)
        const shared = seed % 2 === 0
        if (shared) for (const [i, p] of proposals.entries()) p.call.quote = i + 1 + ". " + p.call.quote
        const run = batch(file, proposals, shared, atCommit)
        // when
        const all = await run()
        // then
        const where = "seed " + seed + " " + JSON.stringify(proposals)
        const scopes = new Map<string, string>(rules.map((r) => [r.id, r.scope]))
        const events = parseLog(all.log).ops
        for (const op of events) {
          if (!("scope" in op)) continue
          if (scopes.has(op.id)) expect(scopes.get(op.id), where).toBe(op.scope)
          if ((op.op === "new" || op.op === "again") && op.t > 1) {
            const receipt = events.find((s) => s.op === "source" && s.key === op.key && s.id === op.id)
            const source = shared
              ? proposals.findIndex((p) => receipt?.op === "source" && receipt.quote === p.call.quote)
              : Number(JSON.parse(op.key)[0])
            expect(op.scope, where).toBe(proposals[source]?.scope)
          }
          scopes.set(op.id, op.scope)
        }
        if (!all.refused.size) continue
        const kept = await run(all.refused)
        expect(kept.log, where).toBe(all.log)
        expect(kept.asked, where).toEqual(all.asked.filter((i) => !all.refused.has(i)))
        for (const i of kept.asked) expect(kept.targets.get(i), where).toBe(all.targets.get(i))
        expect(kept.unanswered, where).toBe(all.unanswered)
      }
    }),
)
