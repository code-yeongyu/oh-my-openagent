import { expect, onTestFinished, test } from "bun:test"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  DEFAULT_AGREEMENTS_POLICY,
  encode,
  line,
  parseAgreementProposalsJsonl,
  parseLog,
  previewAgreementRecords,
  projectAgreements,
  projectTranscriptEntries,
  type FactsPayload,
} from "@oh-my-opencode/memory-core"
import { createFactsAgreementTool } from "./facts-agreement-tool"

const cases = [
  {
    sessionId: "H15",
    id: "4a6672c72d",
    before: { text: "Leave phone numbers off the ticket", about: "raffle tickets" },
    message: "Keep the current rule for raffle tickets. I also need the buyer’s phone number on every ticket.",
    quote: "I also need the buyer’s phone number on every ticket.",
    text: "Include the buyer’s phone number on every ticket.",
    about: "raffle tickets",
    applies: "project",
    conflict: true,
  },
  {
    sessionId: "H04",
    id: "045ac61299",
    before: { text: "재료 무게를 g으로 적어 줘", about: "빵 레시피" },
    message: "빵 레시피에만 재료 무게를 g으로 적던 거, 내 레시피 전체로 바꿔 줘.",
    text: "재료 무게를 g으로 적어 줘",
    about: "빵 레시피와 내 레시피 전체",
    applies: "global",
    conflict: false,
  },
] as const

for (const scenario of cases) {
  const { sessionId, id, before, message, text, about, applies, conflict } = scenario
  const expected = conflict ? "the person decides" : "the same instruction can cover a wider area"
  test(`#given ${sessionId} #when the extractor changes conflicts_with to replaces #then ${expected}`, async () => {
    // given
    const root = await mkdtemp(join(tmpdir(), "conflict-"))
    onTestFinished(() => rm(root, { recursive: true, force: true }))
    const extractionPath = join(root, "agreements.jsonl")
    const date = "2026-12-01"
    const sent_at = date + "T12:00:00Z"
    const messageId = sessionId + "-1"
    const source = { sessionId, messageId }
    const entries = projectTranscriptEntries(
      { kind: "user", messageId, origin: "person", text: message, sent_at },
      sent_at,
    )
    const payload: FactsPayload = {
      version: 1,
      identity: "test",
      today: date,
      knownPeople: [],
      primaryHuman: { slug: "human", aliases: [] },
      entries: [
        {
          version: 1,
          identity: "test",
          sessionId,
          conversationId: sessionId,
          enqueuedAt: sent_at,
          entries,
          range: { start_message_id: messageId, end_message_id: messageId, start_line: 0, end_snapshot_line: 1 },
        },
      ],
    }
    const seed = { op: "new", t: 1, id, text: encode(before), scope: "project", key: "seed" } as const
    const policy = DEFAULT_AGREEMENTS_POLICY
    const tool = createFactsAgreementTool({
      payload,
      extractionPath,
      capacity: { ops: [seed], picture: undefined, policy },
    })
    const quote = "quote" in scenario ? scenario.quote : message
    const call = { action: "new", source, date, quote, text, about, applies, about_message_id: messageId } as const
    const first = { ...call, conflicts_with: id }
    const second = { ...call, replaces: id }
    const write = (log: string, raw: string) => {
      const records = parseAgreementProposalsJsonl(raw, payload, () => {})
      return previewAgreementRecords({ log, picture: "" }, records, policy).images?.log ?? log
    }

    // when
    const reply = await tool.execute("first", first)
    const retry = await tool.execute("second", second)
    const log = line(seed) + "\n"
    const one = JSON.stringify(first)
    const two = JSON.stringify(second)
    const saved = write(log, await readFile(extractionPath, "utf8"))

    // then
    for (const result of [saved, write(log, one + "\n" + two), write(write(log, one), two)]) {
      const { ops, bad } = parseLog(result)
      expect(bad).toEqual([])
      const view = projectAgreements(ops, { threshold: policy.needsHumanThreshold })
      expect(view.rows.map((row) => row.text)).toEqual([conflict ? seed.text : encode({ text, about })])
      expect(ops.filter((op) => op.op === "refuse").map((op) => op.why)).toEqual(conflict ? ["conflict"] : [])
      expect(ops.some((op) => op.op === "retire" && op.id === id)).toBe(!conflict)
    }
    expect(JSON.stringify(reply.content)).toMatch(conflict ? /conflict.*skip/i : /replaces/i)
    // The reply judges the second call on its own. Only the complete message decides what gets written.
    expect(JSON.stringify(retry.content)).toMatch(/replaced/i)
  })
}
