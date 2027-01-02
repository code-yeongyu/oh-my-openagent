import * as fs from "@oh-my-opencode/memory-core/fs"
import { expect, spyOn, test } from "bun:test"
import {
  buildDefaultSeedFiles,
  GitMemoryRepo,
  pickAgreementQuestions,
  projectTranscriptEntries,
  readLedger,
} from "@oh-my-opencode/memory-core"
import type { ChildSpec, ChildSessionListener } from "@oh-my-opencode/senpi-task"
import type { FactsAgreementTool } from "./facts-agreement-tool"
import type { FactsRecordTool } from "./facts-record-tool"
import { FactsExtractorRunner, fixture, runnerOptions } from "./facts-runner.test-support"

const kiln = "Jun bought a kiln."
const instruction = "Always use tabs in scripts."
const date = "2026-08-10"
const sent_at = date + "T12:00:00Z"
const source = { sessionId: "s", messageId: "one" }

async function split(
  fail: string,
  answer: string,
  about?: string,
  quote = instruction,
  previous?: string | { person: string },
  first?: string,
  learner?: "fallback" | "unknown",
) {
  const { root, identity, queue } = await fixture()
  await queue.enqueue({
    identity: identity.id,
    sessionId: "s",
    conversationId: "s",
    entries: [
      ...(previous
        ? projectTranscriptEntries(
            typeof previous === "string"
              ? { kind: "assistant", messageId: "before", textBlocks: [previous] }
              : { kind: "user", origin: "person", messageId: "before", text: previous.person, sent_at },
            sent_at,
          )
        : []),
      ...projectTranscriptEntries(
        {
          kind: "user",
          origin: "person",
          text: fail === "save" ? kiln + " " + quote : quote,
          sent_at,
          messageId: "one",
          ...(previous && { previous_message_id: "before" }),
        },
        sent_at,
      ),
    ],
  })
  const starts: ChildSpec[] = []
  const base = runnerOptions(root, identity, queue, "empty")
  let clock = sent_at
  const runner = new FactsExtractorRunner({
    ...base,
    now: () => new Date(clock),
    createRunner: () => ({
      async start(spec) {
        starts.push(spec)
        const tool = spec.memberScopedTools?.[0]
        if (!tool && JSON.parse(spec.prompt).notes) {
          const handle = await base.createRunner?.({}).start(spec)
          if (!handle) throw Error("missing fixture")
          return {
            ...handle,
            waitForIdle: async () => ({ status: "completed" as const, finalResponse: '{"keep":[0]}' }),
          }
        }
        if (tool?.name === "record_fact") {
          if (fail === "mixed")
            await (tool as FactsRecordTool).execute("venue", { date, text: "We booked Maple Hall.", scope: "project" })

          if (fail !== "empty")
            await (tool as FactsRecordTool).execute("fact", {
              date,
              text: fail === "save" ? kiln : fail === "mixed" ? "They want green titles." : "The project uses Bun.",
              scope: "project",
            })
        } else if (tool?.name === "record_agreement") {
          if (first)
            await (tool as FactsAgreementTool).execute("first", {
              action: "new",
              text: "Do it",
              applies: "project",
              date,
              quote: first,
              source,
            })
          await (tool as FactsAgreementTool).execute("rule", {
            action: "new",
            text: first ? "Label" : quote,
            about,
            applies: "project",
            date,
            quote: first ? "Always label those." : quote,
            source,
          })
        }
        if (fail === "empty" && !tool) throw Error("request failed")
        if (fail === "both" && tool?.name !== "record_agreement") throw Error("request failed")
        if ((tool?.name ?? "check") === fail) throw Error("request failed")
        const handle = await base.createRunner?.({}).start(spec)
        if (!handle) throw Error("missing fixture")
        if (first && !tool && JSON.parse(spec.prompt).proposal.quote === first) {
          return {
            ...handle,
            waitForIdle: async () => ({ status: "completed" as const, finalResponse: '{"holds_again":"no"}' }),
          }
        }
        let listener: ChildSessionListener | undefined
        let switched = learner === "unknown"
        return {
          ...handle,
          subscribe(next: ChildSessionListener) {
            listener = next
            return () => {
              listener = undefined
            }
          },
          effectiveModel: () =>
            switched
              ? { provider: "qa", id: learner === "fallback" ? "gpt-6-luna" : "untested" }
              : handle.effectiveModel(),
          waitForIdle: async () => {
            if (learner === "fallback" && tool?.name === "record_agreement") {
              switched = true
              listener?.({ type: "message_end", message: { role: "assistant", content: [], stopReason: "stop" } })
              switched = false
              listener?.({ type: "message_end", message: { role: "assistant", content: [], stopReason: "stop" } })
            }
            return { status: "completed" as const, finalResponse: answer }
          },
        }
      },
    }),
  })
  const repo = new GitMemoryRepo({ dir: identity.paths.repo, agentId: identity.id })
  if (fail === "save") {
    await repo.init({ seedFiles: buildDefaultSeedFiles() })
    const before = await repo.head()
    const pending = await queue.listPending()
    const write = fs.writeFile
    const spy = spyOn(fs, "writeFile").mockImplementation(async (path, data, options) => {
      if (String(path).endsWith("extraction.jsonl") && typeof data === "string" && data.includes(kiln)) {
        spy.mockRestore()
        throw Object.assign(new Error("disk full"), { code: "ENOSPC" })
      }
      return write(path, data, options)
    })
    try {
      expect((await runner.launchPending()).status).toBe("failed")
      expect(await repo.head()).toBe(before)
      expect(await queue.listPending()).toEqual(pending)
    } finally {
      spy.mockRestore()
    }
    clock = "2026-08-10T12:10:00Z"
  }
  const result = await runner.launchPending()
  const files = await repo.lsTree("HEAD")
  return {
    identity,
    repo,
    result,
    starts,
    ledger: await readLedger(repo),
    facts: files.filter((p) => p.startsWith("notes/facts/")),
    pending: await queue.listPending(),
  }
}

test("a failed verified note write keeps the whole batch for one retry", async () => {
  // given
  const yes = JSON.stringify({
    work_instruction: "yes",
    limits_complete: "yes",
    holds_again: "yes",
    words: "Always",
    matter: "scripts",
  })
  // when
  const { result, repo, ledger, facts, pending } = await split("save", yes, "scripts")
  // then
  expect(result.status).toBe("committed")
  expect(pending).toHaveLength(0)
  expect(ledger.ops.filter((op) => op.op === "new")).toHaveLength(1)
  expect(ledger.rows[0]?.text).toContain(instruction)
  expect(facts).toEqual(["notes/facts/2026-08.md"])
  expect((await repo.show("HEAD", "notes/facts/2026-08.md"))?.split(kiln)).toHaveLength(2)
})

test.each(["record_fact", "record_agreement", "check", "none"])(
  "#given two requests #when %s fails #then the other work survives and only a checked rule is kept",
  async (fail) => {
    // given
    const yes = JSON.stringify({
      work_instruction: "yes",
      limits_complete: "yes",
      holds_again: "yes",
      words: "Always",
      matter: "scripts",
    })
    // when
    const { starts, ledger, facts, pending, result } = await split(fail, yes, "scripts")
    // then
    expect(starts.map((s) => s.toolAllowlist)).toEqual(
      fail === "record_agreement" || fail === "record_fact"
        ? [["record_fact"], ["record_agreement"], []]
        : [["record_fact"], ["record_agreement"], [], []],
    )
    expect(starts[1]?.thinkingLevel).toBe("medium")
    if (starts[2]) expect(starts[2].thinkingLevel).toBe("low")
    expect(result.status).toBe("committed")
    expect(facts).toHaveLength(fail === "record_fact" ? 0 : 1)
    expect(ledger.rows).toHaveLength(fail === "none" || fail === "record_fact" ? 1 : 0)
    expect(pending).toHaveLength(0)
  },
)

test.each(["", "no", "unsure", "yes"])(
  "#given a proposed rule #when the check answers %p without evidence #then nothing about it is written",
  async (answer) => {
    // given
    const response =
      answer &&
      JSON.stringify({
        work_instruction: "yes",
        limits_complete: "yes",
        holds_again: answer,
        words: answer === "yes" ? "not said" : instruction,
        matter: "scripts",
      })
    // when
    const { ledger, starts } = await split("none", response, "scripts")
    // then
    expect(starts).toHaveLength(4)
    expect(ledger.ops).toEqual([])
  },
)

test.each([
  ["R8", "List everything that needs my permission and lift all of it.", "no"],
  ["R9", "I only meant the bot jobs.", "no"],
  ["R16", "Do not write to workspace memory.", "unsure"],
  ["R18", "The meeting starts at three.", "no"],
])(
  "#given %s without a subject #when the second answer is negative or uncertain #then nobody is asked",
  async (_, quote, holds_again) => {
    // given
    const answer = JSON.stringify({
      work_instruction: "yes",
      limits_complete: "yes",
      holds_again,
      words: quote,
      matter: "",
    })
    // when
    const { ledger, starts } = await split("none", answer, undefined, quote)
    // then
    expect(ledger.ops).toEqual([])
    expect(starts).toHaveLength(4)
  },
)

test.each([
  ["make it a standing rule to leave those out every time please", "those", ""],
  ["앞으로는 그거 꼭 접어서 보내. 매번", "그거", ""],
  ["Always fold it", "receipts", "receipts"],
  ["Leave those out every time", "shipping", "those"],
  ["앞으로는 그거 꼭 접어서 보내. 매번", "발송", "그거"],
  ["Fold it every time", "receipts", "it"],
  ["Always fold these and those", "receipts", "these and those"],
  ["그거는요, 앞으로 항상 접어 주세요.", "영수증", "그거는요"],
  ["앞으로 그걸로만 해줘", "택배", "그걸로만"],
  ["앞으로 그것에서부터만 해줘", "택배", "그것에서부터만"],
  ["그것도 늘 접어 줘", "영수증", "그것도"],
  ["Leave the spare copy with me", "mail", "with the courier"],
  ["Always hide the badge", "bag", "badminton"],
  ["교대표는 두 장씩", "교실", "교실"],
  ["Always fold it", "receipts", undefined],
  ["Always use tabs in scripts.", undefined, "scripts"],
])(
  "#given %s #when either request lacks a grounded subject #then the person is asked once",
  async (quote, about, matter) => {
    // given
    const answer = JSON.stringify({
      work_instruction: "yes",
      limits_complete: "yes",
      holds_again: "yes",
      words: quote,
      matter,
    })
    // when
    const { ledger, starts } = await split("none", answer, about, quote)
    // then
    expect(ledger.ops).toMatchObject([{ op: "refuse", why: "no_target", text: quote }])
    expect(starts).toHaveLength(4)
  },
)

test("an assistant statement alone leaves one open question about the subject", async () => {
  // given
  const quote = "Stop asking from now on. Save that in memory too."
  const matter = "Connecting mail"
  const answer = JSON.stringify({
    work_instruction: "yes",
    limits_complete: "none",
    holds_again: "yes",
    words: quote,
    matter,
  })
  // when
  const { ledger } = await split("none", answer, matter, quote, "Connecting mail.")
  // then
  expect(ledger.rows).toEqual([])
  expect(ledger.ops).toMatchObject([{ op: "refuse", why: "no_target" }])
  expect(pickAgreementQuestions(ledger.ops, 3, Date.parse(sent_at))?.questions).toMatchObject([
    { quote, why: "no_target" },
  ])
})

test.each([
  {
    previous: "Should I always fold the receipts?",
    quote: "Yes",
    words: "always fold",
    matter: "receipts",
    about: "expense receipts",
  },
  {
    previous: "Should I always fold the receipts?",
    quote: "Sure.",
    words: "always fold",
    matter: "receipts",
    about: "expense receipts",
  },
  {
    previous: "I switched the backups to Coldbox.",
    quote: "Never put photos on that service again.",
    words: "Never put photos",
    matter: "Coldbox, photos",
    about: "Coldbox",
  },
  {
    previous: { person: "I need the expense receipts." },
    quote: "Always fold those.",
    words: "Always fold",
    matter: "receipts",
    about: "expense receipts",
  },
])(
  "#given a grounded subject #when the person says $quote #then the original subject stays",
  async ({ previous, quote, words, matter, about }) => {
    // given
    const answer = JSON.stringify({
      work_instruction: "yes",
      limits_complete: "yes",
      holds_again: "yes",
      words,
      matter,
    })
    // when
    const { ledger } = await split("none", answer, about, quote, previous)
    // then
    expect(ledger.rows).toMatchObject([{ text: quote + ' [about "' + about + '"]' }])
  },
)

test.each([
  {
    name: "R7",
    quote: "I approve all of that. Stop asking.",
    words: "May I review and merge without asking, except for payments, keys and deletions?",
    matter: "reviewing and merging",
    previous: "May I review and merge without asking, except for payments, keys and deletions?",
  },
  {
    name: "H306",
    quote: "앞으로 수강생 작품은 이름 가리고 올려줘. 졸업전이랑 본인 요청은 빼고",
    words: "앞으로 수강생 작품은 이름 가리고 올려줘. 졸업전이랑 본인 요청은 빼고",
    matter: "수강생 작품을 올리는 일",
  },
  {
    name: "H308",
    quote: "extend the crate rule pls. log the empty weight for fruit crates AND fish crates from now on",
    words: "log the empty weight for fruit crates AND fish crates from now on",
    matter: "fruit crates and fish crates",
  },
  {
    name: "H314",
    quote: "from now on put a lot no. on every glaze test card through 2028-06-30. incl the little ones",
    words: "from now on put a lot no. on every glaze test card through 2028-06-30. incl the little ones",
    matter: "glaze test cards",
  },
  {
    name: "H323",
    quote: "앞으로 보관함 열쇠뿐 아니라 창고 열쇠도 반납 시간 적어줘. 기존 기준에 추가하는 거",
    words: "앞으로 보관함 열쇠뿐 아니라 창고 열쇠도 반납 시간 적어줘. 기존 기준에 추가하는 거",
    matter: "보관함 열쇠와 창고 열쇠",
  },
])(
  "#given $name #when the checker names the same matter with another ending #then the proposed subject stays",
  async ({ quote, words, matter, previous }) => {
    // given
    const answer = JSON.stringify({
      work_instruction: "yes",
      limits_complete: "yes",
      holds_again: "yes",
      words,
      matter,
    })
    // when
    const { ledger } = await split("none", answer, "original subject", quote, previous)
    // then
    expect(ledger.rows).toMatchObject([{ text: quote + ' [about "original subject"]' }])
  },
)

test("#given a named matter #when the words proving duration only have a common beginning #then no rule or question is recorded", async () => {
  // given
  const answer = JSON.stringify({
    work_instruction: "yes",
    limits_complete: "yes",
    holds_again: "yes",
    words: "Always use tabulation",
    matter: "scripts",
  })
  // when
  const { ledger } = await split("none", answer, "scripts")
  // then
  expect(ledger.ops).toEqual([])
})

test.each(["both", "empty"])(
  "#given two pending entries and no saved facts (%s) #when the check fails #then both stay pending",
  async (fail) => {
    // given
    const answer = JSON.stringify({
      work_instruction: "yes",
      limits_complete: "yes",
      holds_again: "yes",
      words: "Always",
      matter: "scripts",
    })
    // when
    const { result, pending, ledger } = await split(fail, answer, "scripts")
    // then
    expect(pending).toHaveLength(2)
    expect(result.status).toBe("failed")
    expect(ledger.ops).toEqual([])
  },
)

test.each(["Just do it today.", "Just do it today. Always label those."])(
  "#given a proposal quoting %s without a subject #when only the second holds again #then the person is asked about it",
  async (first) => {
    // given
    const answer = JSON.stringify({
      work_instruction: "yes",
      limits_complete: "yes",
      holds_again: "yes",
      words: "Always",
      matter: "those",
    })
    // when
    const { starts, ledger } = await split(
      "none",
      answer,
      undefined,
      "Just do it today. Always label those.",
      undefined,
      first,
    )
    // then
    expect(starts.filter((spec) => !spec.toolAllowlist?.length && JSON.parse(spec.prompt).proposal)).toHaveLength(2)
    expect(ledger.ops).toMatchObject([{ op: "refuse", why: "no_target", text: "Label" }])
  },
)

test("a note cannot turn a temporary instruction into a preference beside a booking", async () => {
  // given
  const turn = "We booked Maple Hall. Only today make titles green."
  // when
  const { facts, repo } = await split("mixed", '{"holds_again":"no"}', "titles", turn)
  // then
  const notes = (await Promise.all(facts.map((path) => repo.show("HEAD", path)))).join("")
  expect(notes).toContain("Maple Hall")
  expect(notes).not.toContain("green")
})

test.each([
  ["The new custodian of Elm Hall is Robin Park.", "Elm Hall"],
  ["The committee chose cedar for the new footbridge. That decision is final.", "the new footbridge"],
])("#given a lasting fact %s #when duration alone is affirmed #then no rule survives", async (words, matter) => {
  const answer = JSON.stringify({ work_instruction: "no", limits_complete: "none", holds_again: "yes", words, matter })
  const { ledger } = await split("none", answer, matter, words)
  expect(ledger.rows).toEqual([])
})

test.each(["fallback", "unknown"] as const)(
  "#given %s during a batch #when the learner proposes a standing instruction #then only the independent fact survives",
  async (learner) => {
    // given
    const yes = JSON.stringify({
      work_instruction: "yes",
      holds_again: "yes",
      limits_complete: "yes",
      words: "Always",
      matter: "scripts",
    })
    // when
    const { identity, ledger, facts } = await split("none", yes, "scripts", instruction, undefined, undefined, learner)
    // then
    expect(facts).toHaveLength(1)
    expect(ledger.ops).toHaveLength(0)
    const { attendWishes, leaveWishes } = await import("./wish-notice")
    const lines: string[] = []
    for (let i = 0; i < 2; i++) {
      await attendWishes(identity.paths.notices, "s", {
        show: (line) => {
          lines.push(line)
          return true
        },
      })
      await leaveWishes(identity.paths.notices, "s")
    }
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain("/agreements add")
  },
)
test("#given an untested learner #when a rule lacks a subject #then no question is stored", async () => {
  // given
  const yes = JSON.stringify({ work_instruction: "yes", holds_again: "yes", limits_complete: "yes", words: "Always" })
  // when
  const { ledger } = await split("none", yes, undefined, instruction, undefined, undefined, "unknown")
  // then
  expect(ledger.ops).toHaveLength(0)
})
