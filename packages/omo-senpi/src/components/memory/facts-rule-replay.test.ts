import { expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { applyFactsBatch, decode, proposedId, readLedger, type AgreementCandidate } from "@oh-my-opencode/memory-core"
import { createMemoryTools } from "./tools"
import { boundFixture, IDENTITY } from "./tools.test-support"

const date = "2026-01-05"
const timestamp = Date.parse(date + "T12:00:00Z")
const message = "Review first and Test first"
const report = "Tests were skipped"
const source = { sessionId: "extractor", messageId: "instructions" }
const author = { agentId: IDENTITY, authorName: "Fixture" }
const evidence = (_session: string, id: string) => ({
  origin: "person" as const,
  sentAt: new Date(timestamp + Number(id === "report")).toISOString(),
  text: id === "report" ? report : message,
})
const rule = (text: string, quote: string): AgreementCandidate => ({
  action: "new",
  date,
  source,
  applies: "project",
  about: text === "Test first" ? "tests" : "changes",
  text,
  quote,
})
const proposal = (candidate: AgreementCandidate) => ({
  check: "yes" as const,
  candidate,
  evidence,
  onRefused() {
    throw Error("unexpected refusal")
  },
})

test.each([false, true])(
  "a breach stays with the second rule after restart, intervening tool save %s",
  async (toolFirst) => {
    // given
    const { context, repo } = await boundFixture()
    const review = rule("Review first", "Review first")
    const check = rule("Test first", "Test first")
    const id = proposedId(check, evidence)
    if (!id) throw Error("missing provisional id")
    const batch = {
      batchId: randomUUID(),
      records: [{ scope: "project" as const, date, text: "The project uses fixtures" }],
      agreements: [
        proposal(review),
        proposal(check),
        proposal({ action: "broken", date, id, quote: report, source: { ...source, messageId: "report" } }),
      ],
    }
    if (toolFirst) {
      const [tool] = createMemoryTools(() => context)
      const entry = {
        type: "message",
        id: source.messageId,
        inputAttribution: "user",
        inputUnchanged: true,
        message: { role: "user", timestamp, content: message },
      }
      const ctx = { sessionManager: { getSessionId: () => "tool", getBranch: () => [entry] } }
      const save = () =>
        tool.execute(
          "save",
          { command: "rule", about: "changes", text: "Require review", quote: "Review" },
          undefined,
          undefined,
          ctx,
        )
      expect((await save()).details.outcome).toBe("admitted")
      expect((await save()).details.outcome).toBe("repeated")
    }
    // when
    await expect(
      applyFactsBatch(repo, batch, author, {
        publishRecovery: async () => {
          throw Error("before plan publication")
        },
      }),
    ).rejects.toThrow("before plan publication")
    const committed = await readLedger(repo)
    const retry = await applyFactsBatch(repo, batch, author)
    const replay = await applyFactsBatch(repo, { ...batch, batchId: randomUUID(), records: [] }, author)
    // then
    expect(committed.rows).toHaveLength(2)
    expect(committed.rules.get(id)).toMatchObject({ n: 1 })
    const first = committed.rows.find((row) => row.id !== id)
    expect(first?.n).toBe(0)
    expect(decode(first?.text ?? "").text).toBe(toolFirst ? "Require review" : "Review first")
    expect(retry.outcome).toBe("committed")
    expect(replay.outcome).toBe("no_facts")
    expect((await readLedger(repo)).ops).toEqual(committed.ops)
  },
)
