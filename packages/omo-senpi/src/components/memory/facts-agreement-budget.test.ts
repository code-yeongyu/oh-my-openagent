import { agreementPrompt } from "./facts-agreement-prompts"
import { budgetAgreements } from "./facts-agreement-budget"
import { Agent } from "@code-yeongyu/senpi-agent-core"
import { factsAgreementContract } from "./facts-agreement-tool"
import { factsRecordContract } from "./facts-record-tool"
import { loadFactsPersona, serializeFactsPayload } from "@oh-my-opencode/memory-core"
import { admitOversizedFacts, factsContextFits, factsPrompt } from "./facts-oversized-budget"
import { expect, test } from "bun:test"
import {
  FactsFailureStore,
  measureFactsPayloadBytes,
  MAX_FACTS_PAYLOAD_BYTES,
  decideCommand,
  encode,
  GitMemoryRepo,
  line,
  selectCappedFactsBatch,
  type Op,
} from "@oh-my-opencode/memory-core"
import { readFactsAgreementsPayload } from "./facts-agreements"
import { readFactsPeoplePayload } from "./facts-people-payload"
import { classifyOversizePayload } from "./facts-oversize"
import { FactsTerminalWrites } from "./facts-terminal-writes"
import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { fixture, enqueue } from "./facts-runner.test-support"

test.each([0, 400, 525])(
  "%i people and a hundred long rules leave room for unrelated conversations, with flagged, human and recent rules first",
  async (cards) => {
    // given
    const { identity, queue } = await fixture()
    await enqueue(queue, identity, "session-2", "m2", "Check another fact")
    const repo = new GitMemoryRepo({ dir: identity.paths.repo, agentId: identity.id })
    const ops = hundredRules()
    const flagged = { op: "seen", id: "1111111111", by: "agent", text: "Flagged", t: 0, n: 3, scope: "global" } as const
    ops.push(flagged, { ...flagged, id: "2222222222", text: "Recent agent", n: 0, t: 200 * 86400000 })
    await repo.init({ seedFiles: [{ relativePath: "agreements.ops", content: ops.map(line).join("\n") + "\n" }] })
    const entries = await queue.listPending()
    for (let i = 0; i < cards; i++) {
      const dir = join(repo.dir, "people", "card-" + i)
      await mkdir(dir, { recursive: true })
      await writeFile(join(dir, "card.md"), "---\ndescription: Person - " + "文".repeat(50) + "\n---\n")
    }
    const base = {
      version: 1,
      identity: identity.id,
      today: "2026-08-10",
      ...(await readFactsPeoplePayload(repo.dir)),
    } as const
    expect(base.knownPeople).toHaveLength(cards)
    const failures = new FactsFailureStore({ identityPaths: identity.paths })
    const terminal = new FactsTerminalWrites({ failures, now: () => new Date(), markConsumed: async () => undefined })
    // when
    const { payload } = await readFactsAgreementsPayload(
      repo,
      {
        enabled: true,
        policy: { needsHumanThreshold: 3, maxItems: 128 },
      },
      { envelope: base, entries },
    )
    const envelope = { ...base, ...payload }
    const batch = selectCappedFactsBatch({ entries, envelope, now: new Date() })
    for (let i = 0; i < 5; i++) await classifyOversizePayload({ terminal, envelope, pending: entries, ...batch })
    // then
    expect((await failures.readFailures()).entries).toEqual([])
    expect(entries).toHaveLength(2)
    expect(batch.selected).toHaveLength(2)
    expect(Buffer.byteLength(JSON.stringify(payload, null, 2))).toBeLessThanOrEqual(48 * 1024)
    const rows = payload.agreements ?? []
    if (cards === 525) {
      expect(payload).toEqual({ agreements: [], agreements_omitted: 102 })
      return
    }
    expect(rows[0]?.text).toBe("Flagged")
    expect(rows[1]?.text).toContain("099")
    expect(rows.slice(1).every((row) => row.by === "human")).toBe(true)
    expect(payload).toMatchObject({ agreements_omitted: 102 - rows.length })
  },
)

function hundredRules() {
  const ops: Op[] = []
  for (let i = 0; i < 100; i++) {
    const text = encode({
      text: "文".repeat(190) + String(i).padStart(3, "0"),
      about: "物".repeat(100),
      except: Array(3).fill("例".repeat(70)),
      until: "2099-01-01",
    })
    ops.push(...decideCommand(ops, { op: "add", scope: "global", text }, i * 86400000).ops)
  }
  return ops
}

test.each(["ordinary", "oversized", "context"])(
  "agreement metadata cannot park a standalone %s conversation",
  async (kind) => {
    // given
    const { identity, queue } = await fixture()
    const repo = new GitMemoryRepo({ dir: identity.paths.repo, agentId: identity.id })
    await repo.init({
      seedFiles: [{ relativePath: "agreements.ops", content: hundredRules().map(line).join("\n") + "\n" }],
    })
    const large = kind !== "ordinary"
    if (large) await enqueue(queue, identity, "large", "large", "文".repeat(kind === "context" ? 60000 : 165000))
    const entries = (await queue.listPending()).filter((entry) => !large || entry.sessionId === "large")
    expect(entries).toHaveLength(1)
    const aliases = [""]
    const base = {
      version: 1,
      identity: identity.id,
      today: "2026-08-10",
      knownPeople: [],
      primaryHuman: { slug: "human", aliases },
    } as const
    const empty = { ...base, agreements: [], agreements_omitted: 0, entries }
    if (!large) aliases[0] = "a".repeat(MAX_FACTS_PAYLOAD_BYTES - measureFactsPayloadBytes(empty))
    const model = large ? { contextWindow: kind === "context" ? 212000 : 1048576, maxTokens: 8192 } : undefined
    if (large) expect(admitOversizedFacts(empty, model)).toBe(true)
    else expect(measureFactsPayloadBytes(empty)).toBe(MAX_FACTS_PAYLOAD_BYTES)
    const failures = new FactsFailureStore({ identityPaths: identity.paths })
    const terminal = new FactsTerminalWrites({ failures, now: () => new Date(), markConsumed: async () => undefined })
    // when
    const input = { envelope: base, entries, model: () => model }
    const { payload } = await readFactsAgreementsPayload(
      repo,
      { enabled: true, policy: { maxItems: 128, needsHumanThreshold: 3 } },
      input,
    )
    const envelope = { ...base, ...payload }
    const batch = selectCappedFactsBatch({ entries, envelope, now: new Date() })
    const rejected = batch.oversized.filter((entry) => !admitOversizedFacts({ ...envelope, entries: [entry] }, model))
    await classifyOversizePayload({ terminal, envelope, pending: entries, ...batch, oversized: rejected })
    // then
    expect((await failures.readFailures()).entries).toEqual([])
    expect(batch.envelopeOversized).toBe(false)
    if (!large) {
      expect(payload).toEqual({})
      expect(batch.selected).toEqual(entries)
    } else {
      expect(payload.agreements?.length).toBeGreaterThan(0)
      expect(admitOversizedFacts({ ...envelope, entries }, model)).toBe(true)
    }
  },
)

test.each([
  [60000, 212000, true],
  [60170, 212000, true],
  [30085, 120000, true],
  [30000, 120000, true],
  [32000, 120000, true],
  [32400, 120000, false],
  [29500, 120000, true],
] as const)("both full child requests fit separately at %i characters", async (length, contextWindow, fitsRule) => {
  // given
  const { identity, queue } = await fixture()
  await enqueue(queue, identity, "large", "large", "文".repeat(length))
  const entries = (await queue.listPending()).filter((e) => e.sessionId === "large")
  const repo = new GitMemoryRepo({ dir: identity.paths.repo, agentId: identity.id })
  await repo.init({
    seedFiles: [{ relativePath: "agreements.ops", content: hundredRules().map(line).join("\n") + "\n" }],
  })
  const envelope = {
    version: 1,
    identity: identity.id,
    today: "2026-08-10",
    knownPeople: [],
    primaryHuman: { slug: "human", aliases: [] },
  } as const
  const model = { contextWindow, maxTokens: 8192 }
  // when
  const { payload } = await readFactsAgreementsPayload(
    repo,
    { enabled: true, policy: { maxItems: 128, needsHumanThreshold: 3 } },
    { entries, envelope, model: () => model },
  )
  const text = serializeFactsPayload({ ...envelope, ...payload, entries, agreementEventVersion: 2 })
  await checkRequest(text, model)
  // then
  if (fitsRule) expect(payload.agreements?.length).toBeGreaterThan(0)
  else expect(payload).toEqual({ agreements: [], agreements_omitted: 100 })
})

async function checkRequest(text: string, model: { maxTokens: number; contextWindow: number }) {
  for (const [systemPrompt, prompt, tool] of [
    [loadFactsPersona(), factsPrompt(text), factsRecordContract],
    [agreementPrompt, text, factsAgreementContract],
  ] as const) {
    let fits = false
    const tools = [
      {
        ...tool,
        label: tool.name,
        execute: async () => ({ content: [], details: undefined }),
      },
    ]
    const agent = new Agent({
      initialState: { systemPrompt, tools },
      streamFn(_model, context) {
        fits = factsContextFits(context, model)
        throw new Error("Captured request before transport")
      },
    })
    await agent.prompt(prompt)
    expect(fits).toBe(true)
  }
}

test("seed 6: one agreement does not consume the room needed for message framing", async () => {
  // given
  const { identity, queue } = await fixture()
  await enqueue(queue, identity, "large", "large", "文".repeat(28020))
  const entries = (await queue.listPending()).filter((e) => e.sessionId === "large")
  const envelope = {
    version: 1,
    identity: identity.id,
    today: "2026-08-11",
    knownPeople: [],
    primaryHuman: { slug: "human", aliases: [] },
  } as const
  const rows = [
    { id: "0000000000", text: 'Check [about "docs"]0', scope: "global", by: "human", n: 0, status: "active" },
  ] as const
  const prompt = (list: ReturnType<typeof budgetAgreements>) =>
    serializeFactsPayload({ ...envelope, ...list, entries, agreementEventVersion: 2 })
  const text = prompt(budgetAgreements(rows))
  const bytes = (systemPrompt: string, prompt: string, tool: unknown) =>
    Buffer.byteLength(
      JSON.stringify({
        systemPrompt,
        messages: [{ role: "user", content: [{ type: "text", text: prompt }] }],
        tools: [tool],
      }),
    )
  const largest = Math.max(
    bytes(agreementPrompt, text, factsAgreementContract),
    bytes(loadFactsPersona(), factsPrompt(text), factsRecordContract),
  )
  const tight = { contextWindow: largest + 12288 + 45, maxTokens: 8192 }
  const model = { ...tight, contextWindow: tight.contextWindow + 4096 }
  // when
  const omitted = budgetAgreements(rows, { entries, envelope, model: () => tight })
  const selected = budgetAgreements(rows, { entries, envelope, model: () => model })
  // then
  expect(omitted).toEqual({})
  expect(selected).toEqual({ agreements: [], agreements_omitted: 1 })
  await checkRequest(prompt(selected), model)
})
