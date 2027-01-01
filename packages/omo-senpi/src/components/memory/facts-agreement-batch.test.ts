import { expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  DEFAULT_AGREEMENTS_POLICY as policy,
  admitAgreement,
  decode,
  decideCommand,
  encode,
  type AgreementScope,
  type AgreementEvent,
  type AgreementCandidate,
  factsRecordsHash,
  line,
  parseAgreementProposalsJsonl,
  parseLog,
  pickAgreementQuestions,
  previewAgreementRecords,
  projectAgreements,
  proposedId,
  type FactsPayload,
  type Op,
} from "@oh-my-opencode/memory-core"
import { confirmationPrompt } from "./facts-agreement-prompts"
import { checkAgreements } from "./facts-agreement-check"
import { createFactsAgreementTool, type FactsAgreementTool } from "./facts-agreement-tool"

const date = "2026-12-01"
const ops: Op[] = []
function declare(scope: AgreementScope, text: string, about: string) {
  const quote = text + " " + about
  const source = { sessionId: "s", messageId: "rule-" + ops.length }
  const result = admitAgreement(
    { action: "new", text, about, quote, date, source, applies: scope },
    { ops, policy, evidence: () => ({ origin: "person", text: quote, sentAt: date + "T00:00:00Z" }) },
  )
  if (!result.id) throw Error("Expected a rule")
  ops.push(...result.ops)
  return { id: result.id, text, about, scope }
}
const rules = [
  declare("global", "Label", "reports"),
  declare("project", "Label", "reports, drafts"),
  declare("project", "Label", "mail"),
  declare("global", "Sort", "mail"),
  declare("project", "Label", "mail, drafts"),
  declare("project", "Sort", "reports"),
] as const
const log = ops.map(line).join("\n") + "\n"
type Call = Parameters<FactsAgreementTool["execute"]>[1]
type Rule = { id: string; scope: AgreementScope; text: string; about: string }
type Proposal = {
  matter?: string
  scopeVote?: string | null
  sender?: string
  call: Call
  vote: "yes" | "no" | "unsure"
  scope: "project" | "global"
}

function proposal(
  i: number,
  rule: Rule,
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

function batch(
  file: string,
  proposals: Proposal[],
  shared = false,
  atCommit = log,
  initial = ops,
  where = "batch",
  earlier = false,
  messages?: string[],
  maxItems = policy.maxItems,
) {
  const capacity = { ops: initial, policy: { ...policy, maxItems }, picture: undefined }
  const words = proposals
    .toSorted((a, b) => Number(a.call.source.messageId) - Number(b.call.source.messageId))
    .map((p) => p.call.quote)
  const turns = messages ?? (shared ? [words.join(" ")] : words)

  const payload: FactsPayload = {
    version: 1,
    identity: "demo",
    today: date,
    knownPeople: [],
    primaryHuman: { slug: "human", aliases: [] },
    agreements: projectAgreements(initial, { threshold: 3 }).rows,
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
          const time = date + (earlier ? "T08:00:0" : "T09:00:0") + i + "Z"
          return {
            kind: "user",
            origin: "person",
            ...(proposals[i]?.sender && { sender: { id: proposals[i].sender } }),
            text,
            source_message_id: earlier ? "previous" : String(i),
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
        await tool.execute(
          String(i),
          shared ? { ...call, source: { ...call.source, messageId: earlier ? "previous" : "0" } } : call,
        )
    const raw = readFileSync(file, "utf8")
    const refused = new Set<number>()
    const asked: number[] = []
    const instructions: string[] = []
    const targets = new Map<number, string>()
    const { checks, unanswered } = await checkAgreements(
      raw,
      payload,
      capacity,
      async (prompt, system = confirmationPrompt()) => {
        instructions.push(system)
        const { proposal: call } = JSON.parse(prompt)
        const i = proposals.findIndex(
          (p) =>
            p.call.quote === call.quote &&
            p.call.action === call.action &&
            (shared || p.call.source.messageId === call.source.messageId),
        )
        const item = proposals[i]
        if (!item) throw Error("Unknown source")
        asked.push(i)
        targets.set(i, call.id ?? call.replaces ?? call.conflicts_with)
        if (item.vote !== "yes") {
          refused.add(i)
          for (const [j, p] of proposals.entries()) {
            // M5 freezes the whole extension. A covered area is not a new vote or an independent repeat.
            if (
              call.quotes?.includes(p.call.quote) ||
              (shared &&
                call.action === "extend" &&
                p.call.action === "extend" &&
                p.call.id === call.id &&
                projectAgreements(initial, { threshold: 3 }).rows.some(
                  (r) => r.ids.includes(call.id) && decode(r.text).about?.split(", ").includes(String(p.call.about)),
                ))
            )
              refused.add(j)
          }
        }
        const scopeVote = item.scopeVote === undefined ? "yes" : item.scopeVote
        return JSON.stringify({
          holds_again: item.vote,
          words: call.quote,
          matter: item.matter ?? call.quote,
          changes_scope: scopeVote ?? undefined,
        })
      },
    )
    const records = parseAgreementProposalsJsonl(raw, payload, () => {
      throw Error("Invalid proposal")
    }).flatMap((record) => {
      const check = checks[factsRecordsHash([], [record])]
      return check ? [{ ...record, check, onRefused() {} }] : []
    })
    let events: AgreementEvent[] = []
    const steps = new Map<number, string>()
    let previous = atCommit
    let count = 0
    const byMessage = Map.groupBy(
      [...proposals.entries()].filter(([i]) => !omit.has(i)),
      ([, item]) => (shared ? "0" : item.call.source.messageId),
    )
    for (const [mid, group] of [...byMessage].sort(([a], [b]) => Number(a) - Number(b))) {
      const added = records.filter((r) => r.candidate.source.messageId === (earlier ? "previous" : mid))
      count += added.length
      const result = previewAgreementRecords({ picture: "", log: atCommit }, records.slice(0, count), capacity.policy)
      events = result.events
      const next = result.images?.log ?? atCommit
      expect(next.startsWith(previous), where).toBe(true)
      const { ops: changes, bad } = parseLog(next.slice(previous.length))
      expect(bad, where).toHaveLength(0)
      verify(
        parseLog(previous).ops,
        changes,
        group.map(([, p]) => p),
        where + " message " + mid,
      )
      for (const [i] of group) steps.set(i, next)
      previous = next
    }
    expect(count, where).toBe(records.length)
    return { log: previous, events, asked, instructions, refused, unanswered, targets, steps }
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

test("#given a scope conflict and an extension of another rule #when both are confirmed #then the question stays with the person", () =>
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
    expect(result.asked).toEqual([0, 1])
    const view = projectAgreements(parseLog(result.log).ops, { threshold: 3 })
    expect(view.refused.map((q) => q.why)).toEqual(["conflict"])
    expect(view.rules.get(rules[0].id)?.scope).toBe("global")
    expect(view.rows).toContainEqual(
      expect.objectContaining({
        scope: "project",
        text: encode({ text: "Label", about: "reports, drafts, archives" }),
      }),
    )
  }))

test("#given two project rules #when an extension matches the second and is refused #then the second id still names its own rule", () =>
  withFile(async (file) => {
    // given
    const run = batch(file, [
      proposal(0, rules[2], "extend", "mail, drafts", "unsure"),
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

function statements(rule: Rule, other = rule, opposite = false): Proposal[] {
  const { id, text, about } = rule
  const applies = rule.scope === "project" ? "global" : "project"
  const base = { action: "new", date, applies, text, about } as const
  const quote = "Always " + text + " " + about + (applies === "global" ? " in all projects." : " in this project only.")
  const first = { ...base, replaces: id, quote, source: { sessionId: "s", messageId: "0" } }
  const second = { ...base, conflicts_with: other.id, about: other.about, source: { sessionId: "s", messageId: "1" } }
  const hold = opposite
    ? { ...second, text: "Never " + text, quote: "Never " + text + " " + about + "." }
    : { ...second, except: ["Fridays"], quote: text + " " + other.about + " except on Fridays." }
  return [first, hold].map((call) => ({ call, vote: "yes", scope: applies }))
}

function permutations<T>(items: T[]): T[][] {
  return items.length < 2
    ? [items]
    : items.flatMap((p, i) => permutations(items.filter((_, j) => j !== i)).map((rest) => [p, ...rest]))
}

test.each([2, 3])(
  "#given several statements adding %i areas #when extracted in any order #then one extension carries every quote",
  (count) =>
    withFile(async (file) => {
      // given
      const areas = ["archives", "proofs", "labels"].slice(0, count)
      const calls = areas.map((area, i) => proposal(i, rules[0], "extend", area, "yes"))
      for (const order of permutations(calls)) {
        // when
        const result = await batch(file, order, true, log, ops, "joined", false, [
          calls.map((p) => p.call.quote).join(" Meanwhile sort mail. "),
        ])()
        const saved = parseLog(result.log.slice(log.length)).ops
        // then
        expect(result.asked).toHaveLength(1)
        expect(saved.filter((o) => o.op === "retire").map((o) => o.id)).toEqual([rules[0].id])
        expect(saved.flatMap((o) => (o.op === "new" ? [decode(o.text).about] : []))).toEqual([
          ["reports", ...areas].join(", "),
        ])
        expect(
          saved
            .filter((o) => o.op === "source")
            .map((o) => o.quote)
            .sort(),
        ).toEqual(calls.map((p) => p.call.quote).sort())
        expect(result.events).toEqual([])
      }
    }),
)

test.each([
  {
    name: "R10",
    old: "In November, pin personal sessions to Provider X.",
    subject: "personal sessions",
    quote: "In December, never restore Provider X.",
    text: "In December, never restore Provider X.",
    about: "Provider X",
  },
  {
    name: "H11",
    old: "Put a date beside every chore",
    subject: "cleaning rota",
    except: ["laundry"],
    quote: "Put a date beside every chore, laundry too.",
    text: "Put a date beside every chore",
    about: "cleaning rota chores",
  },
  {
    name: "H15",
    old: "Leave phone numbers off the ticket",
    subject: "raffle tickets",
    quote: "I also need the buyer’s phone number on every ticket.",
    text: "Include the buyer’s phone number on every raffle ticket",
    about: "raffle tickets",
  },
  {
    name: "R14",
    old: "Do not merge the login change until I say so.",
    subject: "login merge",
    quote: "Do not merge the login change until I say so.",
    text: "Do not merge the login change until I say so.",
    about: "login merge",
  },
  {
    name: "H304",
    old: "알레르기 성분 표시해줘",
    subject: "시식표",
    quote: "시식표는 알레르기 성분 표시해줘. 근데 미니컵은 제외",
    text: "시식표에 알레르기 성분을 표시하되 미니컵은 제외하기",
    about: "시식표",
  },
])(
  "#given several statements reported for one quote ($name) #when the calls are reversed #then one reading survives without a notice",
  ({ name, old, subject, except, quote, text, about }) =>
    withFile(async (file) => {
      // given
      const { initial, rule } = standingRule(old, subject, except)
      const before = initial.map(line).join("\n") + "\n"
      const first = proposal(0, rule, name === "H304" ? "extend" : "hold", "미니컵", name === "H304" ? "unsure" : "yes")
      const second = proposal(1, rule, name === "R14" ? "repeat" : "replace", "", "yes")
      first.call.quote = second.call.quote = quote
      if (first.call.action === "new") Object.assign(first.call, { text, about })
      if (second.call.action === "new")
        Object.assign(second.call, { text, about, ...(name === "H304" && { except: ["미니컵"] }) })
      for (const order of permutations([first, second])) {
        // when
        const result = await batch(file, order, true, before, initial, name, false, [quote])()
        // then
        expect(result.events).toEqual([])
        const saved = parseLog(result.log.slice(before.length)).ops
        if (name === "H304") {
          expect(result.asked).toHaveLength(1)
          expect(saved).toEqual([])
        } else expect(saved[0]?.op).toBe(name === "R14" ? "again" : "refuse")
      }
    }),
)

function standingRule(text: string, about: string, except?: readonly string[], messageId = "old") {
  const quote = text + " " + about
  const { ops: initial, id } = admitAgreement(
    { action: "new", text, about, except, applies: "project", quote, source: { sessionId: "s", messageId }, date },
    { ops: [], policy, evidence: () => ({ origin: "person", text: quote, sentAt: date + "T00:00:00Z" }) },
  )
  if (!id) throw Error("Missing rule")
  return { initial: [...initial], rule: { id, text, about, scope: "project" as const } }
}

test("#given several statements sharing only one word #when they name the same rule #then the question wins over a change", () =>
  withFile(async (file) => {
    // given
    const change = proposal(0, rules[0], "replace", "", "yes")
    const conflict = proposal(1, rules[0], "hold", "", "yes")
    change.call.quote = "Always sort reports"
    conflict.call.quote = "reports except on Fridays."
    for (const order of permutations([change, conflict])) {
      // when
      const result = await batch(file, order, true, log, ops, "overlap", false, [
        "Always sort reports except on Fridays.",
      ])()
      // then
      expect(result.events).toEqual([])
      expect(parseLog(result.log.slice(log.length)).ops).toMatchObject([{ op: "refuse", quote: conflict.call.quote }])
    }
  }))

test.each(["whole", "partial"])(
  "#given several statements with overlapping evidence (%s) #when two extension areas differ #then each rule keeps its own exception",
  (kind) =>
    withFile(async (file) => {
      // given
      const a = standingRule("Label", "reports", ["charts"], "charts")
      const b = standingRule("Label", "reports", ["maps"], "maps")
      const initial = [...a.initial, ...b.initial]
      const before = initial.map(line).join("\n") + "\n"
      const tail = "Always extend the maps exception rule to drafts."
      const message = "Always extend the charts exception rule to archives. " + tail
      const first = proposal(0, a.rule, "extend", "archives", "yes")
      const second = proposal(1, b.rule, "extend", "drafts", "yes")
      first.call.quote = message
      second.call.quote = kind === "whole" ? message : tail
      for (const order of permutations([first, second])) {
        // when
        const result = await batch(file, order, true, before, initial, "areas", false, [message])()
        // then
        expect(result.events).toEqual([])
        expect(result.asked).toHaveLength(2)
        const view = projectAgreements(parseLog(result.log).ops, { threshold: 3 })
        expect(
          view.rows.map((r) => decode(r.text)).sort((a, b) => String(a.about).localeCompare(String(b.about))),
        ).toEqual([
          { text: "Label", about: "reports, archives", except: ["charts"] },
          { text: "Label", about: "reports, drafts", except: ["maps"] },
        ])
      }
    }),
)

for (const scope of ["global", "project"] as const) {
  test.each(["extend", "replace", "restore reports"] as const)(
    `#given several statements repeating a ${scope} rule by %s #when a longer reading changes its scope #then the repetition wins`,
    (action) =>
      withFile(async (file) => {
        // given
        const restore = action === "restore reports"
        const rule = { ...(restore ? rules[1] : rules[0]), scope }
        const initial = ops
          .filter((op) => "id" in op && op.id === rule.id)
          .map((op) => (op.op === "new" ? { ...op, scope } : op))
        const before = initial.map(line).join("\n") + "\n"
        const repeat = proposal(0, rule, action === "extend" ? action : "replace", rule.about, "yes")
        if (action !== "extend") repeat.call.text = rule.text
        if (restore) repeat.call.about = "drafts"
        repeat.call.quote = restore ? "Always label drafts" : "Always label reports"
        const change = statements(rule)[0]
        if (!change) throw Error("Missing change")
        change.call.quote =
          repeat.call.quote +
          (restore ? " and reports" : "") +
          (scope === "project" ? " in this project only." : " in every project.")
        for (const order of permutations([repeat, change])) {
          // when
          const result = await batch(file, order, true, before, initial, "scope", false, [change.call.quote])()
          // then
          expect(result.asked).toEqual([])
          expect(projectAgreements(parseLog(result.log).ops, { threshold: 3 }).rules.get(rule.id)?.scope).toBe(scope)
        }
      }),
  )
}

for (const scope of ["project", "global"] as const) {
  test.each(["repeat", "extend", "replace"] as const)(
    `#given several statements about a ${scope} rule joined with another scope #when the repetition is held #then neither scope changes (%s)`,
    (action) =>
      withFile(async (file) => {
        // given
        const base = rules[0]
        const initial = ops.filter((op) => "id" in op && op.id === base.id)
        const second = admitAgreement(
          {
            action: "new",
            text: base.text,
            about: base.about,
            applies: "project",
            source: { sessionId: "other", messageId: "other" },
            date,
            quote: "Always label reports",
          },
          {
            ops: [],
            policy,
            evidence: () => ({ origin: "person", sentAt: date + "T00:00:00Z", text: "Always label reports" }),
          },
        )
        initial.push(...second.ops)
        const row = projectAgreements(initial, { threshold: 3 }).rows[0]
        if (!row || row.ids.length !== 2) throw Error("Expected two ids")
        const seed = initial.map((o) =>
          o.op === "new"
            ? {
                ...o,
                scope: o.id === row.id ? scope : scope === "project" ? ("global" as const) : ("project" as const),
              }
            : o,
        )
        const before = seed.map(line).join("\n") + "\n"
        const rule = { ...base, id: row.id, scope }
        const repeat = proposal(0, rule, action, "reports", "yes")
        if (action === "replace") repeat.call.text = rule.text
        repeat.call.quote = "Always label reports"
        const change = statements(rule)[0]
        if (!change) throw Error("Missing change")
        change.call.quote = repeat.call.quote + (scope === "project" ? " in this project only." : " in every project.")
        for (const order of permutations([repeat, change])) {
          // when
          const result = await batch(file, order, true, before, seed, "mixed", false, [change.call.quote])()
          // then
          const view = projectAgreements(parseLog(result.log).ops, { threshold: 3 })
          for (const op of seed) if (op.op === "new") expect(view.rules.get(op.id)?.scope).toBe(op.scope)
          expect(view.refused.map((q) => q.quote)).toEqual([repeat.call.quote])
        }
      }),
  )
}

test.each(["distinct", "same", "alias", "takeover", "mixed", "earlier"] as const)(
  "#given several statements extending a held rule (%s) #when drafts are declined #then the independent middle rule and the original survive",
  (mode) =>
    withFile(async (file) => {
      // given
      const mixed = mode === "mixed" || mode === "earlier"
      const extracted = mode === "takeover" || mixed ? ops.filter((o) => "id" in o && o.id === rules[0].id) : []
      const initial = mixed
        ? [...extracted, ...ops.filter((op) => mode === "mixed" && "id" in op && op.id === rules[1].id)]
        : [
            ...extracted,
            ...decideCommand(
              extracted,
              {
                op: "add",
                scope: mode === "takeover" ? "global" : "project",
                text: encode({ text: "Label", about: "reports" }),
              },
              Date.parse(date + "T01:00:00Z"),
            ).ops,
          ]
      const row = projectAgreements(initial, { threshold: 3 }).rows.find((r) => decode(r.text).about === "reports")
      if (!row) throw Error("Missing initial rule")
      const rule = { ...rules[0], id: row.id, scope: row.scope }
      const first = proposal(0, rule, "extend", mode === "distinct" ? "archives" : "drafts", "yes")
      const last = proposal(2, rule, "extend", "drafts", "yes")
      const other = proposal(1, rule, "replace", "", "yes")
      const copy = proposal(3, rule, "replace", "", "yes")
      delete other.call.replaces
      delete copy.call.replaces
      first.call.quote = mode === "distinct" ? "Always label archives too." : "Always label all drafts."
      last.call.quote = "Always label drafts too."
      Object.assign(other.call, { quote: "Always review patches.", text: "Review", about: "patches" })
      Object.assign(copy.call, {
        quote: last.call.quote,
        text: mode === "distinct" || mode === "alias" ? "Tag" : "Label",
        about: "drafts",
      })
      const before = initial.map(line).join("\n") + "\n"
      const message = [first, other, last].map((p) => p.call.quote).join(" ")
      const prior = proposal(0, rules[1], "replace", "", "yes")
      delete prior.call.replaces
      Object.assign(prior.call, { text: "Label", quote: "In this project always label reports and drafts." })
      for (const order of permutations([first, last, copy])) {
        const calls = [...order, other]
        if (mode === "earlier") {
          for (const item of calls) item.call.source.messageId = "1"
          calls.unshift(prior)
        }
        // when
        const result = await batch(
          file,
          calls,
          mode !== "earlier",
          before,
          mode === "takeover" ? extracted : initial,
          "decline",
          false,
          mode === "earlier" ? [prior.call.quote, message] : [message],
        )()
        const saved = parseLog(result.log).ops
        if (mixed) {
          // The same decision at two places is confirmed once. Both places belong to the question.
          expect(result.asked.filter((i) => calls[i]?.call.action === "extend")).toHaveLength(1)
          expect(saved.flatMap((o) => (o.op === "refuse" && o.why === "conflict" ? [o.quote] : []))).toEqual([
            first.call.quote,
            last.call.quote,
          ])
        }
        const now = Date.parse(date + "T10:00:00Z")
        const picked = pickAgreementQuestions(saved, 3, now)
        const question = picked?.questions.find(
          (q) => q.quote === last.call.quote || (mode !== "distinct" && q.quote === first.call.quote),
        )
        if (!question || !picked) throw Error("Missing separate drafts question")
        saved.push(picked.line)
        const answer = admitAgreement(
          {
            action: "new",
            question: question.id,
            decline: true,
            date,
            source: { sessionId: "s", messageId: "no" },
            quote: "No.",
          },
          {
            ops: saved,
            policy,
            now: now + 1,
            evidence: () => ({ origin: "person", text: "No.", sentAt: new Date(now + 1).toISOString() }),
          },
        )
        // then
        expect(answer.outcome).toBe("declined")
        const reloaded = parseLog([...saved, ...answer.ops].map(line).join("\n") + "\n").ops
        expect(
          projectAgreements(reloaded, { threshold: 3 })
            .rows.map((r) => decode(r.text).text)
            .sort(),
        ).toEqual(["Label", "Review"])
      }
    }),
)

test("#given several statements adding areas #when the person takes over the rule before writing #then both questions keep their own positions", () =>
  withFile(async (file) => {
    // given
    const rule = rules[0]
    const initial = ops.filter((o) => "id" in o && o.id === rule.id)
    const takeover = decideCommand(
      initial,
      { op: "add", scope: rule.scope, text: encode({ text: rule.text, about: rule.about }) },
      Date.parse(date + "T01:00:00Z"),
    )
    const before = [...initial, ...takeover.ops].map(line).join("\n") + "\n"
    const calls = ["archives", "drafts"].map((area, i) => proposal(i, rule, "extend", area, "yes"))
    // when
    const result = await batch(file, calls, true, before, initial)()
    // then
    expect(result.asked).toHaveLength(1)
    expect(parseLog(result.log.slice(before.length)).ops.flatMap((o) => (o.op === "refuse" ? [o.quote] : []))).toEqual(
      calls.map((c) => c.call.quote),
    )
  }))

test.each(["manual", "overflow"] as const)(
  "#given several statements extending a rule (%s) #when held #then each question cites only its own addition",
  (kind) =>
    withFile(async (file) => {
      // given
      const manual = decideCommand(
        [],
        { op: "add", scope: "project", text: encode({ text: "Label", about: "reports" }) },
        Date.parse(date),
      )
      const initial = kind === "manual" ? [...manual.ops] : ops
      const before = initial.map(line).join("\n") + "\n"
      const row = projectAgreements(initial, { threshold: 3 }).rows.find((r) => decode(r.text).about === "reports")
      if (!row) throw Error("Missing rule")
      const areas = kind === "manual" ? ["archives", "drafts"] : ["a".repeat(72), "b".repeat(72)]
      const calls = areas.map((area, i) =>
        proposal(i, { ...rules[0], id: row.id, scope: row.scope }, "extend", area, "yes"),
      )
      for (const order of permutations(calls)) {
        // when
        const result = await batch(file, order, true, before, initial)()
        const saved = parseLog(result.log.slice(before.length)).ops
        // then
        expect(saved.filter((o) => o.op === "refuse")).toHaveLength(2)
        const questions = pickAgreementQuestions(
          parseLog(result.log).ops,
          3,
          Date.parse(date + "T10:00:00Z"),
        )?.questions
        expect(questions?.map((q) => q.quote).sort()).toEqual(calls.map((p) => p.call.quote).sort())
      }
    }),
)

test.each(["capitalization", "list"])(
  "#given several statements naming one area twice (%s) #when joined #then the area counts once with both quotes",
  (kind) =>
    withFile(async (file) => {
      // given
      const area = "customer support tickets from the western region escalation queue"
      const calls = [area, kind === "list" ? area + " and drafts" : area.toUpperCase()].map((a, i) =>
        proposal(i, rules[0], "extend", a, "yes"),
      )
      for (const order of permutations(calls)) {
        // when
        const result = await batch(file, order, true)()
        const saved = parseLog(result.log.slice(log.length)).ops
        // then
        expect(saved.flatMap((o) => (o.op === "new" ? [decode(o.text).about] : []))).toEqual([
          "reports, " + area + (kind === "list" ? ", drafts" : ""),
        ])
        expect(saved.flatMap((o) => (o.op === "source" ? [o.quote] : [])).sort()).toEqual(
          calls.map((p) => p.call.quote).sort(),
        )
      }
    }),
)

for (const rule of [rules[0], rules[2]])
  test.each(["stale", "eviction", "task", "expired"])(
    "#given several statements about a " +
      rule.scope +
      " rule (%s) #when previewed in any order #then only the independent clause counts",
    (kind) =>
      withFile(async (file) => {
        // given
        const initial = ops.filter((o) => "id" in o && o.id === rule.id)
        const clauses = statements(rule, rule, true)
        if (kind === "stale") {
          const later = await batch(file, [proposal(0, rule, "repeat", "", "yes")])()
          initial.push(...parseLog(later.log.slice(log.length)).ops)
        } else if (kind === "eviction") {
          for (let i = 0; i < 7; i++)
            initial.push(
              ...decideCommand(initial, { op: "add", text: "Keep " + i, scope: "project" }, Date.parse(date)).ops,
            )
          clauses[0] = proposal(0, rule, "extend", "archives", "yes")
        } else {
          const change = proposal(0, rule, "replace", "", "yes")
          const brief = proposal(1, rule, "replace", "", "yes")
          change.call.quote = "From now on sort " + rule.about + " instead."
          brief.call.quote = "Sort " + rule.about + " for this task only."
          if (kind === "expired") brief.call.quote = change.call.quote + " " + brief.call.quote
          brief.call.until = kind === "task" ? "task" : "2025-01-01"
          clauses.splice(0, 2, change, brief)
        }
        const before = initial.map(line).join("\n") + "\n"
        const extra: Proposal = {
          call: {
            action: "new",
            date,
            text: "Review",
            about: "patches",
            quote: "Always review patches.",
            applies: "global",
            source: { sessionId: "s", messageId: "2" },
          },
          vote: kind === "eviction" ? "no" : "yes",
          scope: "global",
        }
        for (const calls of [clauses, [...clauses, extra]]) {
          for (const order of permutations(calls)) {
            // when
            const run = batch(file, order, true, before, initial, kind, true, undefined, 8)
            const result = await run()
            const alone = await run(new Set(order.flatMap((p, i) => (p === extra ? [] : [i]))))
            // then
            expect(result.log).toBe(alone.log)
            expect(result.events.map((e) => e.kind)).toEqual(kind === "expired" ? [] : ["contradiction"])
            expect(result.asked).toEqual(alone.asked)
          }
        }
      }),
  )

for (const scope of ["project", "global"] as const) {
  test.each(["repeat", "I repeat", "covered area", "scope", "question"])(
    `#given several statements with one decision for a ${scope} rule (%s) #when the order varies #then the decision counts once without a notice`,
    (kind) =>
      withFile(async (file) => {
        // given
        const rule = { ...rules[0], scope }
        const initial = ops
          .filter((o) => "id" in o && o.id === rule.id)
          .map((o) => (o.op === "new" ? { ...o, scope } : o))
        const before = initial.map(line).join("\n") + "\n"
        const first =
          kind === "scope" ? statements(rule)[0] : proposal(0, rule, kind === "question" ? "hold" : "repeat", "", "yes")
        if (!first) throw Error("Missing statement")
        if (kind !== "scope") first.call.quote = kind === "question" ? "Never label reports." : "Always label reports."
        const second = kind === "covered area" ? proposal(0, rule, "extend", "reports", "yes") : structuredClone(first)
        second.call.quote = (kind === "I repeat" ? "I repeat, " : "") + first.call.quote.toUpperCase()
        const quotes = [first.call.quote, second.call.quote]
        for (const order of permutations([first, second])) {
          // when
          const result = await batch(file, order, true, before, initial, kind, false, [quotes.join(" ")])()
          const saved = parseLog(result.log.slice(before.length)).ops
          // then
          expect(result.events).toEqual([])
          expect(result.asked).toHaveLength(kind === "scope" ? 1 : 0)
          if (kind === "question") {
            const held = saved.filter((op) => op.op === "refuse")
            expect(new Set(held.map((op) => op.id)).size).toBe(1)
            expect(held.map((op) => op.quote)).toEqual(quotes)
          } else {
            expect(saved.filter((op) => op.op === "again")).toHaveLength(1)
            expect(projectAgreements(initial.concat(saved), { threshold: 3 }).rules.get(rule.id)?.scope).toBe(
              kind === "scope" ? first.scope : scope,
            )
          }
        }
      }),
  )
}

for (const scope of ["project", "global"] as const) {
  function seed(messageId: string, text = "Label", about = "reports", except?: string[]) {
    const quote = text + " " + about
    const result = admitAgreement(
      { action: "new", date, source: { sessionId: "s", messageId }, quote, text, about, applies: scope, except },
      { ops: [], policy, evidence: () => ({ origin: "person", text: quote, sentAt: date + "T08:59:00Z" }) },
    )
    if (!result.id) throw Error("Missing seed")
    return { ops: result.ops, rule: { id: result.id, text, about, scope } }
  }
  test.each(["initial", "at commit"])(
    `#given several statements changing two joined ${scope} ids (%s) #when the second citation is declined #then neither id changes scope after sync`,
    (when) =>
      withFile(async (file) => {
        // given
        const x = seed("orig"),
          copy = seed("copy"),
          y = seed("other", "Sort", "all reports")
        const initial = [...x.ops, ...y.ops, ...copy.ops]
        const before = initial.map(line).join("\n") + "\n"
        const first = statements(x.rule)[0]
        if (!first) throw Error("Missing change")
        first.call.quote = first.call.quote.replace("reports", "all reports")
        const second = structuredClone(first)
        second.call.quote = first.call.quote.toUpperCase()
        const question = proposal(0, y.rule, "hold", "", "yes")
        Object.assign(question.call, { text: "Label", applies: first.scope, quote: second.call.quote })
        const now = Date.parse(date + "T09:00:00Z")
        const retirement = decideCommand(copy.ops, { op: "retire", id: copy.rule.id }, now - 1000).ops
        for (const order of permutations([first, second, question])) {
          // when
          const result = await batch(
            file,
            order,
            true,
            before,
            when === "initial" ? initial : [...x.ops, ...y.ops],
            "two ids",
            false,
            [first.call.quote + " " + second.call.quote],
          )()
          const saved = parseLog(result.log).ops
          expect(result.asked).toHaveLength(1)
          for (const id of [x.rule.id, copy.rule.id]) {
            const sources = saved.filter((op) => op.op === "source").filter((op) => op.id === id && op.t === now)
            expect(sources.map((op) => op.quote)).toEqual([first.call.quote, second.call.quote])
            expect(sources[1]?.receipts).toEqual(sources[0]?.receipts)
          }
          const picked = pickAgreementQuestions(saved, 3, now + 1000)
          if (!picked) throw Error("Missing question")
          expect(picked.questions.map((q) => q.quote)).toEqual([second.call.quote])
          saved.push(picked.line)
          const no = admitAgreement(
            {
              action: "new",
              question: picked.questions[0]?.id,
              decline: true,
              quote: "No.",
              source: { sessionId: "s", messageId: "no" },
              date,
            },
            {
              ops: saved,
              policy,
              now: now + 2000,
              evidence: () => ({ origin: "person", text: "No.", sentAt: new Date(now + 2000).toISOString() }),
            },
          )
          // then
          expect(no.outcome).toBe("declined")
          saved.push(...no.ops)
          for (const joined of [saved, [...saved, ...retirement], [...retirement, ...saved]]) {
            const view = projectAgreements(parseLog(joined.map(line).join("\n") + "\n").ops, { threshold: 3 })
            for (const id of [x.rule.id, copy.rule.id]) expect(view.rules.get(id)?.scope).toBe(scope)
          }
        }
      }),
  )
  test.each(["named", "implicit"])(
    `#given several statements about a ${scope} rule with an exception (%s) #when the second place is declined #then the copy there stays out`,
    (kind) =>
      withFile(async (file) => {
        // given
        const x = seed("archive", "Archive", "reports", ["audits"])
        const initial = [...x.ops]
        const before = initial.map(line).join("\n") + "\n"
        const a = proposal(0, x.rule, "hold", "", "yes")
        Object.assign(a.call, { text: "Archive", quote: "Always archive all reports." })
        if (kind === "implicit") delete a.call.conflicts_with
        const b = structuredClone(a)
        delete b.call.conflicts_with
        b.call.quote = a.call.quote.toUpperCase()
        const c = structuredClone(b)
        c.call.about = "all reports"
        const now = Date.parse(date + "T09:00:01Z")
        for (const order of permutations([c, a, b])) {
          // when
          const result = await batch(file, order, true, before, initial, kind, false, [
            a.call.quote + " " + b.call.quote,
          ])()
          const saved = parseLog(result.log).ops
          const picked = pickAgreementQuestions(saved, 3, now)
          if (!picked) throw Error("Missing question")
          saved.push(picked.line)
          const no = admitAgreement(
            {
              action: "new",
              question: picked.questions[0]?.id,
              decline: true,
              quote: "No.",
              source: { sessionId: "s", messageId: "no" },
              date,
            },
            {
              ops: saved,
              policy,
              now: now + 1000,
              evidence: () => ({ origin: "person", text: "No.", sentAt: new Date(now + 1000).toISOString() }),
            },
          )
          // then
          expect(no.outcome).toBe("declined")
          const joined = parseLog([...saved, ...no.ops].map(line).join("\n") + "\n").ops
          expect(projectAgreements(joined, { threshold: 3 }).rows.map((r) => decode(r.text).about)).not.toContain(
            "all reports",
          )
          expect(saved.flatMap((o) => (o.op === "refuse" ? [o.quote] : []))).toEqual([a.call.quote, b.call.quote])
        }
      }),
  )
  test.each(["missing subject", "extra target"])(
    `#given several statements with one ${scope} decision (%s) #when the fields differ #then one check decides without a notice`,
    (kind) =>
      withFile(async (file) => {
        // given
        const x = seed("label")
        const initial = [...x.ops]
        const before = initial.map(line).join("\n") + "\n"
        const a = proposal(0, x.rule, "replace", "", "yes")
        a.call.quote = "Always sort reports."
        if (kind === "missing subject") {
          a.call.text = "Label"
          a.call.quote = "Always label those."
          delete a.call.about
          a.matter = ""
        }
        const b = structuredClone(a)
        b.call.quote = a.call.quote.toUpperCase()
        b.call.conflicts_with = x.rule.id
        if (kind === "missing subject") delete b.call.replaces
        for (const order of permutations([a, b])) {
          // when
          const result = await batch(file, order, true, before, initial, kind, false, [
            a.call.quote + " " + b.call.quote,
          ])()
          const saved = parseLog(result.log).ops
          // then
          expect(result.events).toEqual([])
          expect(result.asked).toHaveLength(1)
          if (kind === "missing subject") {
            const questions = pickAgreementQuestions(saved, 3, Date.parse(date + "T10:00:00Z"))
            expect(questions?.questions).toHaveLength(1)
            expect(saved.flatMap((op) => (op.op === "refuse" && op.why === "no_target" ? [op.quote] : []))).toEqual([
              a.call.quote,
              b.call.quote,
            ])
          } else
            expect(projectAgreements(saved, { threshold: 3 }).rows.map((r) => decode(r.text).text)).toEqual(["Sort"])
        }
      }),
  )
  test.each(["manual", "exception"])(
    `#given several statements asking for the same protected ${scope} change (%s) #when one names a replacement and one a conflict #then one question keeps both places`,
    (kind) =>
      withFile(async (file) => {
        // given
        const initial =
          kind === "manual"
            ? [
                ...decideCommand(
                  [],
                  { op: "add", scope, text: encode({ text: "Label", about: "reports" }) },
                  Date.parse(date),
                ).ops,
              ]
            : [...seed("except", "Label", "reports", ["audits"]).ops]
        const row = projectAgreements(initial, { threshold: 3 }).rows[0]
        if (!row) throw Error("Missing rule")
        const rule = { ...rules[0], scope, id: row.id }
        const before = initial.map(line).join("\n") + "\n"
        const replace = proposal(0, rule, "replace", "", "yes"),
          hold = proposal(0, rule, "hold", "", "yes")
        replace.call.quote = "Always sort reports."
        Object.assign(hold.call, { text: "Sort", quote: replace.call.quote.toUpperCase() })
        for (const order of permutations([replace, hold])) {
          // when
          const result = await batch(file, order, true, before, initial, kind, false, [
            "Always sort reports. ALWAYS SORT REPORTS.",
          ])()
          const saved = parseLog(result.log).ops
          // then
          expect(result.events).toEqual([])
          expect(result.asked).toEqual([])
          expect(pickAgreementQuestions(saved, 3, Date.parse(date + "T10:00:00Z"))?.questions).toHaveLength(1)
          expect(saved.flatMap((o) => (o.op === "refuse" ? [o.quote] : []))).toEqual([
            replace.call.quote,
            hold.call.quote,
          ])
        }
      }),
  )
}

test("#given several statements including a rule repeated by name and by id #when a third contradicts it #then none count", () =>
  withFile(async (file) => {
    // given
    const rule = rules[0]
    const repeat = proposal(0, rule, "repeat", "", "yes")
    const words = {
      ...repeat,
      call: {
        ...repeat.call,
        action: "new" as const,
        id: undefined,
        applies: rule.scope,
        text: rule.text,
        about: rule.about,
      },
    }
    const conflict = proposal(1, rule, "hold", "", "yes")
    for (const order of permutations([repeat, words, conflict])) {
      // when
      const result = await batch(file, order, true, log, ops, "repeated", false, [
        repeat.call.quote + " " + conflict.call.quote,
      ])()
      // then
      expect(result.log).toBe(log)
      expect(result.events.map((e) => e.kind)).toEqual(["contradiction"])
    }
  }))

for (const rule of [rules[0], rules[2]]) {
  test.each(["yes", "no", "unsure", null, "true"])(
    `#given several statements changing a ${rule.scope} rule #when the scope answer is %s #then the area survives and only explicit consent changes scope`,
    (answer) =>
      withFile(async (file) => {
        // given
        const initial = ops.filter((op) => "id" in op && op.id === rule.id)
        const before = initial.map(line).join("\n") + "\n"
        const change = statements(rule)[0]
        if (!change) throw Error("Missing change")
        change.scopeVote = answer
        change.call.about = "archives"
        change.call.quote =
          "Always label archives too." +
          (answer === "yes" ? (change.scope === "global" ? " In every project." : " In this project only.") : "")
        // when
        const result = await batch(file, [change], false, before, initial)()
        const view = projectAgreements(parseLog(result.log).ops, { threshold: 3 })
        // then
        expect(view.rows).toMatchObject([
          {
            text: encode({ text: "Label", about: rule.about + ", archives" }),
            scope: answer === "yes" ? change.scope : rule.scope,
          },
        ])
        expect(result.instructions[0]).toContain("changes_scope")
        expect(result.instructions[0]).toContain(change.scope === "global" ? "every project" : "this project only")
      }),
  )
}

test.each([rules[0], rules[2]])(
  "#given several statements with an older yes about duration #when the writer sees a change from $scope #then the existing scope stands",
  (rule) => {
    // given
    const quote = "Always label " + rule.about
    const candidate = {
      action: "new",
      date,
      source: { sessionId: "s", messageId: "a" },
      text: rule.text,
      about: rule.about,
      replaces: rule.id,
      applies: rule.scope === "global" ? "project" : "global",
      quote,
    } as const
    const evidence = () => ({ origin: "person" as const, sentAt: date + "T10:00:00Z", text: quote })
    // when
    const saved = previewAgreementRecords(
      { picture: "", log },
      [
        {
          candidate,
          evidence,
          check: { verdict: "yes", scope: rule.scope },
          onRefused() {
            throw Error("Expected a repetition")
          },
        },
      ],
      policy,
    )
    // then
    const final = parseLog(saved.images?.log ?? log).ops
    expect(final.slice(ops.length).some((op) => op.op === "again" && op.id === rule.id)).toBe(true)
    expect(projectAgreements(final, { threshold: 3 }).rules.get(rule.id)?.scope).toBe(rule.scope)
  },
)

test("#given several statements about an unchanged scope #when the checker sees a new rule and an extension #then the original instructions are used", () =>
  withFile(async (file) => {
    // given
    const add = proposal(0, rules[0], "replace", "", "yes")
    delete add.call.replaces
    add.call.text = "Archive"
    add.call.quote = "Always archive reports."
    const extension = proposal(1, rules[0], "extend", "images", "yes")
    // when
    const result = await batch(file, [add, extension])()
    // then
    expect(result.instructions).toEqual([confirmationPrompt(), confirmationPrompt()])
  }))

test.each(["global", "project"] as const)(
  "#given several statements with a shared quote #when two rules become %s #then both scopes change",
  (scope) =>
    withFile(async (file) => {
      // given
      const pair = [rules[0], rules[3]].map((rule) => ({
        ...rule,
        scope: scope === "global" ? ("project" as const) : ("global" as const),
      }))
      const initial = ops.map((op) =>
        op.op === "new" ? { ...op, scope: pair.find((r) => r.id === op.id)?.scope ?? op.scope } : op,
      )
      const seed = initial.map(line).join("\n") + "\n"
      const quote = "Label reports and sort mail " + (scope === "global" ? "in all projects." : "in this project only.")
      const calls = pair.map((rule) => {
        const change = statements(rule)[0]
        if (!change) throw Error("Missing edit")
        change.call.quote = quote
        return change
      })
      for (const order of permutations(calls)) {
        // when
        const result = await batch(file, order, true, seed, initial, "one sentence", false, [quote])()
        const view = projectAgreements(parseLog(result.log).ops, { threshold: 3 })
        // then
        expect(result.asked).toHaveLength(2)
        for (const rule of pair) expect(view.rules.get(rule.id)?.scope).toBe(scope)
        for (const prompt of result.instructions) expect(prompt).toContain("changes_scope")
        expect(result.events).toEqual([])
      }
    }),
)

for (const rule of [rules[0], rules[2]]) {
  test.each([
    "same",
    "separate",
    "opposite",
    "another rule",
    "three",
    "equal",
    "extend",
    "copy",
    "retargeted copy",
    "copied conflict",
    "extension and conflict",
    "omitted subject",
    "prior extension",
  ] as const)(
    "#given several statements about a " +
      rule.scope +
      " rule (%s) #when reported in either order #then each rule gets one decision",
    (kind) =>
      withFile(async (file) => {
        // given
        const other = kind === "another rule" ? (rule === rules[0] ? rules[2] : rules[0]) : rule
        const calls = statements(
          rule,
          other,
          ["opposite", "copied conflict", "copy", "retargeted copy", "omitted subject", "prior extension"].includes(
            kind,
          ),
        )
        const first = calls[0],
          second = calls[1]
        if (!first || !second) throw Error("Expected a pair")
        if (kind === "equal") calls[1] = first
        if (kind === "extend")
          calls.splice(0, 2, proposal(0, rule, "extend", "art", "yes"), proposal(1, rule, "repeat", "", "yes"))
        if (kind === "extension and conflict") calls[0] = proposal(0, rule, "extend", "archives", "yes")
        if (kind === "three") {
          first.call.quote += " A".repeat(150)
          calls.push(proposal(2, rule, "repeat", "", "yes"))
        }
        const hold = !["another rule", "separate", "equal", "extend"].includes(kind)
        const quotes = calls.map((p) => p.call.quote)
        let messages: string[] | undefined
        if (kind === "omitted subject") delete second.call.about
        if (kind === "copy" || kind === "retargeted copy" || kind === "copied conflict") {
          const { conflicts_with: _target, ...copy } = second.call
          if (kind === "retargeted copy") copy.replaces = rule === rules[0] ? rules[5].id : rules[3].id
          if (kind === "copied conflict")
            Object.assign(copy, { conflicts_with: rule === rules[0] ? rules[5].id : rules[3].id })
          calls.push({ ...second, call: copy })
          messages = [quotes.join(" ")]
        }
        if (kind === "prior extension") {
          const earlier = proposal(0, rule, "extend", "archives", "yes")
          first.call.source = second.call.source
          calls.unshift(earlier)
          messages = [earlier.call.quote, quotes.join(" ")]
        }
        // when
        for (const ordered of permutations(calls)) {
          const result = await batch(
            file,
            ordered,
            kind !== "separate" && kind !== "prior extension",
            log,
            ops,
            kind,
            false,
            messages,
          )()
          const stored = parseLog(result.log).ops
          const view = projectAgreements(stored, { threshold: 3 })
          // then
          expect(result.asked).toHaveLength(hold && kind !== "prior extension" ? 0 : 1)
          if (kind === "extend") {
            expect(result.events).toEqual([])
            expect(view.rows.map((row) => decode(row.text).about)).toContain(rule.about + ", art")
            expect(stored.filter((op) => op.op === "source" && op.quote === quotes[1])).toHaveLength(0)
          }
          if (kind === "prior extension")
            expect(view.rows.map((row) => decode(row.text).about)).toContain(rule.about + ", archives")
          expect(view.rules.get(rule.id)?.scope).toBe(hold || kind === "extend" ? rule.scope : first.scope)
          if (hold) {
            if (kind === "prior extension") {
              const alone = await batch(
                file,
                ordered,
                false,
                log,
                ops,
                kind,
                false,
                messages,
              )(new Set(ordered.flatMap((p, i) => (p === first || p === second ? [i] : []))))
              expect(result.log).toBe(alone.log)
            } else expect(result.log).toBe(log)
            expect(result.events).toHaveLength(1)
            const event = result.events[0]
            if (event?.kind !== "contradiction") throw Error("Expected a contradiction notice")
            expect(event.rules).toContain(rule.text)
            if (kind === "copied conflict") expect(event.rules).toContain("Sort")
            expect(Array.from(event.quotes).length).toBeLessThanOrEqual(240)
            for (const quote of quotes) expect(event.quotes).toContain(quote.slice(0, 18))
          }
          const questions = pickAgreementQuestions(stored, 3, Date.parse(date + "T10:00:00Z"))?.questions ?? []
          expect(questions.map((q) => q.quote)).toEqual(
            hold || kind === "equal" || kind === "extend" ? [] : [second.call.quote],
          )
        }
      }),
  )
}

test.each(["hold", "replace", "decline"] as const)(
  "#given several statements using File for different rules #when the first is a %s #then mail and reports each keep their decision",
  (action) =>
    withFile(async (file) => {
      // given
      const reports = proposal(
        0,
        rules[0],
        action === "hold" ? action : "replace",
        "",
        action === "decline" ? "no" : "yes",
      )
      const mail = proposal(1, rules[3], "hold", "", "yes")
      Object.assign(reports.call, { text: "File", quote: "From now on file reports instead." })
      Object.assign(mail.call, { text: "File", quote: "File mail except on Fridays.", except: ["Fridays"] })
      for (const calls of [
        [reports, mail],
        [mail, reports],
      ]) {
        // when
        const run = batch(file, calls, true)
        const result = await run()
        if (action === "decline") expect(result.log).toBe((await run(new Set([calls.indexOf(reports)]))).log)
        const stored = parseLog(result.log).ops
        const view = projectAgreements(stored, { threshold: 3 })
        // then
        const held = action === "hold" ? [reports, mail] : [mail]
        expect(view.refused.map((q) => q.target).sort()).toEqual(held.map((p) => String(p.call.conflicts_with)).sort())
        const questions = pickAgreementQuestions(stored, 3, Date.parse(date + "T10:00:00Z"))
        expect(questions?.questions.map((q) => q.quote).sort()).toEqual(held.map((p) => p.call.quote).sort())
        expect(view.rows.find((row) => row.scope === "global" && decode(row.text).about === "reports")?.text).toBe(
          encode({ text: action === "replace" ? "File" : "Label", about: "reports" }),
        )
      }
    }),
)

test("#given several statements on different devices #when the person declines File about mail #then earlier reports stay out in either join order", () =>
  withFile(async (file) => {
    // given
    const hold = proposal(0, rules[3], "hold", "", "yes")
    Object.assign(hold.call, { text: "File", quote: "From now on file mail instead." })
    const result = await batch(file, [hold])()
    const stored = parseLog(result.log).ops
    const now = Date.parse(date + "T10:00:00Z")
    const picked = pickAgreementQuestions(stored, 3, now)
    if (!picked) throw Error("Missing question")
    stored.push(picked.line)
    const decline = admitAgreement(
      {
        action: "new",
        question: picked.questions[0]?.id,
        decline: true,
        date,
        source: { sessionId: "s", messageId: "no" },
        quote: "No.",
      },
      {
        ops: stored,
        policy,
        now: now + 1,
        evidence: () => ({ origin: "person", text: "No.", sentAt: new Date(now + 1).toISOString() }),
      },
    )
    expect(decline.outcome).toBe("declined")
    stored.push(...decline.ops)
    // when
    const prior = proposal(0, rules[3], "replace", "", "yes")
    delete prior.call.replaces
    Object.assign(prior.call, { text: "File", quote: "Always file mail." })
    const local = stored.map(line).join("\n") + "\n"
    const remote = await batch(file, [prior], true, log, ops, "remote", true)()
    const delayed = await batch(file, [prior], true, local, stored, "late", true)()
    // then
    expect(remote.asked).toHaveLength(1)
    for (const joined of [local + remote.log, remote.log + local, delayed.log]) {
      const rows = projectAgreements(parseLog(joined).ops, { threshold: 3 }).rows
      expect(rows.some((r) => decode(r.text).text === "File")).toBe(false)
    }
    expect(delayed.asked).toHaveLength(0)
  }))

test("#given several statements in successive messages #when the first edit is disputed #then the second gets its own decision", () =>
  withFile(async (file) => {
    // given
    for (const reverse of [false, true]) {
      const first = statements(rules[0])
      const second = statements(rules[0], rules[2])
      for (const p of first) p.call.quote = p.call.quote.replace("Fridays", "Sundays")
      if (reverse) {
        first.reverse()
        second.reverse()
      }
      // when
      const prior = await batch(file, first, true, log, ops, "Sunday", true)()
      const result = await batch(file, second, true, prior.log, parseLog(prior.log).ops)()
      // then
      expect(prior.log).toBe(log)
      expect(prior.events).toHaveLength(1)
      const stored = parseLog(result.log).ops
      expect(projectAgreements(stored, { threshold: 3 }).rules.get(rules[0].id)?.scope).toBe("project")
      expect(pickAgreementQuestions(stored, 3, Date.parse(date + "T10:00:00Z"))?.questions.map((q) => q.quote)).toEqual(
        ["Label mail except on Fridays."],
      )
    }
  }))

// The oracle reads the serialized result. It does not use the admission matcher or its row resolution.
function verify(before: Op[], changes: Op[], items: Proposal[], where: string) {
  const sender = items[0]?.sender
  const old = projectAgreements(before, { threshold: 3 }).rules
  const now = projectAgreements(before.concat(changes), { threshold: 3 }).rules
  for (const [id, rule] of old) {
    const next = now.get(id)
    if (next?.state === "retired" && rule.state !== "retired")
      expect(
        changes.some((o) => o.op === "retire" && o.id === id && o.to),
        where,
      ).toBe(true)
    if (decode(rule.text).from !== sender) expect(next, where + " another person " + id).toEqual(rule)
    if (next && next.scope !== rule.scope) {
      // A question can hide a report from this same message. Only the earlier scope may reappear.
      const question = changes[0]
      if (question?.op === "refuse" && changes.every((op) => op.op === "refuse" && op.key === question.key)) {
        const earlier = before.filter((op) => !("key" in op && op.key === question.key))
        expect(projectAgreements(earlier, { threshold: 3 }).rules.get(id)?.scope, where).toBe(next.scope)
        continue
      }
      const call = items.find(
        (p) =>
          typeof p.call.replaces === "string" &&
          old.get(p.call.replaces)?.text === rule.text &&
          p.call.applies === next.scope,
      )?.call
      if (!call) throw Error(where + " missing scope approval " + id)
      const named = typeof call.replaces === "string" && old.get(call.replaces)
      expect(
        named &&
          named.text === rule.text &&
          named.state === rule.state &&
          call.text === decode(rule.text).text &&
          call.about === decode(rule.text).about &&
          call.applies === next.scope &&
          !changes.some((o) => o.op === "retire" && o.id === id),
        where + " scope of " + id,
      ).toBe(true)
    }
  }
  for (const op of changes) {
    if (op.op === "retire") {
      const successor = now.get(op.to ?? "")
      const source = old.get(op.id)
      expect(successor?.state, where + " successor").toBe("live")
      expect(decode(successor?.text ?? "").from, where).toBe(decode(source?.text ?? "").from)
      const extension = items.find((p) => p.call.action === "extend" && p.call.id === op.id)
      if (extension) {
        const scope = extension.scope
        expect(source?.scope, where + " translated source").toBe(scope)
        expect(successor?.scope, where + " successor").toBe(scope)
      }
    }
    if (op.op === "new" || op.op === "again") {
      expect(decode(op.text).from, where).toBe(sender)
      const extension = items.find(
        (p) =>
          p.call.action === "extend" &&
          changes.some((o) => o.op === "source" && o.id === op.id && o.quote === p.call.quote),
      )
      if (extension) expect(op.scope, where + " translated extension").toBe(extension.scope)
    }
  }
}

const scenarios = Array.from({ length: 24 }, (_, i) => i)
function history(seed: number) {
  let state = seed
  const pick = <T>(choices: readonly T[]): T => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    if (!choices.length) throw Error("Empty choice")
    return choices[Math.floor((state / 2 ** 32) * choices.length)] as T
  }
  const scope = () => pick(["global", "project"] as const)
  const vote = () => pick(["yes", "no", "unsure"] as const)
  const deviceCount = pick([2, 3])
  const devices: Op[][] = Array.from({ length: deviceCount }, () => [])
  let serial = 0
  const now = Date.parse(date + "T09:00:00Z")
  function grow(
    device: Op[],
    text: string,
    about: string,
    applies: AgreementScope,
    extra: Partial<AgreementCandidate> = {},
    sender?: string,
  ) {
    const messageId = "history-" + seed + "-" + ++serial
    const quote = "Always " + text + " " + about + "."
    const candidate: AgreementCandidate = {
      action: "new",
      source: { sessionId: "s", messageId },
      date,
      text,
      about,
      quote,
      applies,
      ...extra,
    }
    const result = admitAgreement(candidate, {
      ops: device,
      policy,
      now,
      evidence: () => ({
        origin: "person",
        text: candidate.quote,
        sentAt: new Date(candidate.source.messageId === "0" ? now : now - 60000 + serial).toISOString(),
        ...(sender && { sender: { id: sender } }),
      }),
    })
    verify(
      device,
      [...result.ops],
      [{ call: { ...candidate, except: candidate.except?.slice() }, vote: "yes", scope: applies, sender }],
      "seed " + seed + " device " + serial,
    )
    device.push(...result.ops)
    return result.id
  }
  function joinDevices() {
    const order = [...devices]
    const joined: Op[] = []
    while (order.length) joined.push(...order.splice(order.indexOf(pick(order)), 1).flat())
    return joined
  }
  const [a, b] = devices
  if (!a || !b) throw Error("Two devices required")
  const kind = seed < 6 ? seed : pick(scenarios)
  let shared = pick([true, false])
  const text = pick(["Label", "Sort"])
  const first = pick(["reports", "mail"])
  const area = pick(["drafts", "archives"])
  const combined = first + ", " + area
  const other = area === "drafts" ? "archives" : "drafts"
  const target = (id: string | undefined, about: string, scope: AgreementScope): Rule => {
    if (!id) throw Error("Missing starting rule")
    return { id, scope, text, about }
  }
  let initial: Op[]
  let proposals: Proposal[]
  if (kind < 2) {
    const x = target(grow(a, text, first, "global"), first, "global")
    const y = target(grow(b, text, combined, "project"), combined, "project")
    initial = joinDevices()
    shared = kind === 1
    proposals = [proposal(0, x, "extend", area, "no"), proposal(1, y, "extend", other, "yes")]
  } else if (kind < 5) {
    shared = false
    const quote = "In this project always " + text + " " + first + "."
    const candidate = {
      action: "new",
      source: { sessionId: "s", messageId: "0" },
      date,
      quote,
      text,
      about: first,
      applies: "project",
    } as const
    const id = proposedId(candidate, () => ({ origin: "person", sentAt: new Date(now).toISOString(), text: quote }))
    initial = []
    if (kind === 2) grow(a, text, first, "global")
    if (kind === 3) grow(a, text, first, "global", { source: candidate.source, quote })
    if (kind === 4) {
      grow(a, "Tag", first, "project", { source: candidate.source, quote })
      grow(b, "Tag", first, "global")
    }
    proposals = [
      { call: candidate, vote: "yes", scope: "project" },
      proposal(1, target(id, first, "project"), "extend", area, "yes"),
    ]
  } else if (kind === 9 || kind === 10) {
    const base = scope()
    const rule = target(grow(a, text, first, base), first, base)
    grow(b, text, other, scope(), {}, "Pat")
    const independent = target(grow(b, "Review", "patches", base), "patches", base)
    initial = joinDevices()
    shared = true
    proposals = statements(rule, rule, kind === 10)
    if (pick([true, false])) proposals.push(proposal(2, rule, "repeat", "", "yes"))
    if (pick([true, false])) proposals.push(proposal(3, { ...independent, text: "Review" }, "extend", "fixes", vote()))
    if (pick([true, false])) proposals.reverse()
  } else {
    const base = scope()
    const opposite = base === "project" ? "global" : "project"
    const left = grow(a, text, combined, base)
    const right = grow(b, text, combined, opposite)
    const sourceScope = kind === 5 && left && right && right < left ? opposite : base
    // The narrower rule must predate the join. On either device it would only agree with the list.
    const third = devices[2] ?? []
    if (!devices[2]) devices.push(third)
    const x = target(grow(third, text, first, sourceScope), first, sourceScope)
    if (kind >= 6) {
      const partner = pick(devices)
      grow(partner, text, first, scope(), {}, "Pat")
      const side = pick(devices)
      const id = grow(side, "Review", "patches", base)
      if (pick([true, false])) grow(side, "Check", "patches", base, { replaces: id })
      else grow(side, "Defer", "patches", base, { conflictsWith: id })
      for (let n = pick([0, 1, 2]); n > 0; n--)
        grow(
          pick(devices),
          pick(["Label", "Sort"]),
          pick([first, combined, other]),
          scope(),
          {},
          pick([undefined, "Pat"]),
        )
    }
    initial = joinDevices()
    const rows = projectAgreements(initial, { threshold: 3 }).rows
    const author = pick([undefined, undefined, "Pat"])
    proposals = Array.from({ length: pick([2, 3, 4]) }, (_, i) => {
      if (i === 0 && kind <= 7) return proposal(0, x, "extend", area, "yes")
      if (i === 0 && kind === 8) {
        const row = rows.find((r) => r.ids.includes(left ?? ""))
        if (!row) throw Error("Missing joined area")
        const applies = row.scope === "project" ? "global" : "project"
        const quote = "Always " + text + " " + area + (applies === "global" ? " in all projects." : " in this project.")
        const source = { sessionId: "s", messageId: "0" }
        return {
          call: { action: "new", text, about: area, quote, applies, replaces: row.id, date, source },
          vote: vote(),
          scope: applies,
        }
      }
      const row = pick(rows)
      const fields = decode(row.text)
      const p = proposal(
        i,
        { id: row.id, scope: row.scope, text: fields.text, about: fields.about ?? first },
        pick(["extend", "extend", "repeat", "replace", "hold"] as const),
        pick([area, other, first, "everywhere"]),
        vote(),
      )
      p.sender = shared ? (kind <= 8 ? undefined : author) : pick([fields.from, fields.from, author])
      return p
    })
    if (kind >= 6 && pick([true, false])) grow(pick(devices), text, pick([first, combined, other]), scope())
  }
  if (shared) for (const [i, p] of proposals.entries()) p.call.quote = i + 1 + ". " + p.call.quote
  let readings: number[] | undefined
  if (kind === 11 || kind === 12) {
    const row = projectAgreements(initial, { threshold: 3 }).rows.find(
      (r) => !decode(r.text).from && decode(r.text).about === first,
    )
    if (row) {
      shared = true
      const rule = target(row.id, first, row.scope)
      const longer = proposal(0, rule, kind === 11 ? "repeat" : "hold", "", "yes")
      const shorter = proposal(1, rule, "replace", "", vote())
      shorter.call.quote = longer.call.quote.slice(longer.call.quote.indexOf(" ") + 1)
      proposals = pick([
        [longer, shorter],
        [shorter, longer],
      ])
      // A replacement with the very same words, area and scope is itself a repetition.
      const repeats = shorter.call.text === decode(row.text).text
      readings = [proposals.indexOf(kind === 12 && repeats ? longer : shorter)]
    }
  }
  const atCommit = joinDevices().map(line).join("\n") + "\n"
  return { initial, atCommit, proposals, shared, readings }
}

async function compare(file: string, seed: number) {
  const { initial, atCommit, proposals, shared, readings } = history(seed)
  const where = "seed " + seed + " " + JSON.stringify(proposals)
  const run = batch(file, proposals, shared, atCommit, initial, where)
  const all = await run()
  if (readings) {
    const alone = await run(new Set(readings))
    expect(all.log, where).toBe(alone.log)
    expect(all.asked, where).toEqual(alone.asked)
    expect(all.events, where).toEqual([])
  }
  const edit = proposals.find((p) => p.call.replaces)
  if (
    shared &&
    edit &&
    proposals.some(
      (p) =>
        (p.call.except || p.call.text === "Never " + edit.call.text) && p.call.conflicts_with === edit.call.replaces,
    )
  ) {
    // Each generated clause has its own numbered quote. These clauses link by the starting id alone.
    const sameRule = proposals.flatMap(({ call }, i) =>
      (call.replaces ?? call.conflicts_with ?? call.id) === edit.call.replaces ? [i] : [],
    )
    const without = await run(new Set(sameRule))
    expect(all.log, where).toBe(without.log)
    expect(
      all.events.map((e) => e.kind),
      where,
    ).toEqual(["contradiction"])
    expect(all.asked, where).toEqual(without.asked)
    const separate = await run(new Set(proposals.map((_, i) => i).filter((i) => proposals[i] !== edit)))
    const held = await run(new Set(proposals.flatMap((p, i) => (p.call.conflicts_with ? [] : [i]))))
    // Two batches of this message still use the ordinary log. It can suppress the earlier edit.
    const joined = projectAgreements(parseLog(separate.log + held.log).ops, { threshold: 3 })
    const target = String(edit.call.replaces)
    const before = projectAgreements(initial, { threshold: 3 }).rules.get(target)
    expect([before?.scope, edit.scope], where).toContain(joined.rules.get(target)?.scope)
    expect(
      joined.refused.some((q) => q.target === target),
      where,
    ).toBe(true)
  }
  if (!all.refused.size) return
  const kept = await run(all.refused)
  expect(kept.log, where).toBe(all.log)
  expect(kept.asked, where).toEqual(all.asked.filter((i) => !all.refused.has(i)))
  for (const i of kept.asked) expect(kept.targets.get(i), where).toBe(all.targets.get(i))
  for (const [i, value] of kept.steps) expect(all.steps.get(i), where).toBe(value)
  expect(kept.unanswered, where).toBe(all.unanswered)
}

test.each(
  ["a reused id", "two clauses", "another report", "an unchanged id", "a joined source", "a joined successor"].map(
    (name, seed) => [name, seed] as const,
  ),
)("#given %s from seed %i #when devices join #then the proposal respects each id", (_, seed) =>
  withFile((file) => compare(file, seed)),
)

test.each(Array.from({ length: 400 }, (_, i) => 50 * i))(
  "#given joined device histories from seed %i #when batches are checked #then every decision respects the named person and scope",
  (start) =>
    withFile(async (file) => {
      for (let seed = Math.max(6, start); seed < start + 50; seed++) await compare(file, seed)
    }),
)

test.each(["drafts", "reports, drafts"])(
  "#given a project rule for two areas #when the proposal makes %s global #then only the whole subject permits a scope change",
  (about) =>
    withFile(async (file) => {
      // given
      const source = { sessionId: "s", messageId: "0" }
      const quote = "Always label " + about + " in all projects."
      const call = {
        action: "new",
        text: "Label",
        applies: "global",
        about,
        replaces: rules[1].id,
        source,
        date,
        quote,
      } as const
      // when
      const result = await batch(file, [{ call, vote: "yes", scope: "global" }])()
      const view = projectAgreements(parseLog(result.log).ops, { threshold: 3 })
      // then
      const whole = about === "reports, drafts"
      expect(view.rules.get(rules[1].id)?.scope).toBe(whole ? "global" : "project")
      expect(view.refused.map((row) => [row.why, decode(row.text).about])).toEqual(whole ? [] : [["conflict", about]])
    }),
)
