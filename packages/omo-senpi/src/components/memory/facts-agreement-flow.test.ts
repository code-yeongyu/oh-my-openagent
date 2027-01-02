import { wishMarker } from "./wish-notice"
import { wishSurface } from "./wish-surface.test-support"
import { describe, expect, test } from "bun:test"
import { rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

import {
  AGREEMENTS_PATH,
  GitMemoryRepo,
  type FactsQueue,
  agreementId,
  parseAgreementsLedger,
  parseMemoryFile,
  projectTranscriptEntries,
  buildDefaultSeedFiles,
  readLedger,
} from "@oh-my-opencode/memory-core"
import { OmoConfigSchema } from "@oh-my-opencode/omo-config-core"
import type { ChildHandle, ChildSpec, InProcessRunnerLike } from "@oh-my-opencode/senpi-task"

import { AGREEMENT_FLAGGED_ENTRY_TYPE, renderAgreementFlaggedEntry } from "./agreement-notice"
import { createMemoryBinding } from "./binding"
import { registerAgreementsCommand } from "./commands/agreements"
import { fakeCommandContext, fakeDeps, invoke } from "./commands/commands.test-support"
import { createMemoryIdentityContext } from "./context"
import { MemoryFakeExtensionAPI, memorySettings } from "./memory.test-support"
import { createMemoryNoticeInputs } from "./wiring-notice-inputs"
import { readFactsAgreementsPayload } from "./facts-agreements"
import type { FactsAgreementTool } from "./facts-agreement-tool"
import { FACTS_AGREEMENT_TOOL_NAME } from "./facts-agreement-tool"
import type { FactsExtractorRunnerOptions } from "./facts-runner-types"
import { agreementPrompt } from "./facts-agreement-prompts"
import { fixture, runnerOptions, FactsExtractorRunner, scriptedConfirmation } from "./facts-runner.test-support"

const MONITOR = "Never filter the message monitor output"
const MONITOR_ID = agreementId(MONITOR)
const LEDGER = `---\ndescription: Agreements\n---\n\n- [global] ${MONITOR} <!-- id: ${MONITOR_ID}; by: agent; n: 2; since: 2026-08-01; last: 2026-08-09; status: active -->\n`

function enqueueRule(
  queue: FactsQueue,
  identity: string,
  id: string,
  text: string,
  conversationId = "session-1",
  sender?: { id: string },
) {
  return queue.enqueue({
    identity,
    sessionId: "session-1",
    conversationId,
    entries: projectTranscriptEntries(
      { kind: "user", origin: "person", sender, messageId: id, text, sent_at: "2026-08-10T00:00:00.000Z" },
      "2026-08-10T00:00:00.000Z",
    ),
  })
}

function withMaxItems(
  load: FactsExtractorRunnerOptions["loadConfig"],
  maxItems: number,
): FactsExtractorRunnerOptions["loadConfig"] {
  return () => {
    const loaded = load()
    return {
      ...loaded,
      config: OmoConfigSchema.parse({ ...loaded.config, memory: { agreements: { max_items: maxItems } } }),
    }
  }
}

type AgreementToolLike = {
  readonly name: string
  readonly execute: (id: string, params: Record<string, unknown>) => Promise<{ readonly isError?: boolean }>
}

function handle(spec: ChildSpec): ChildHandle {
  return {
    task_id: spec.taskId,
    sessionId: `session-${spec.taskId}`,
    effectiveModel: () => ({ provider: "qa", id: "gpt-6.3-astra" }),
    steer: async () => undefined,
    followUp: async () => undefined,
    abort: async () => undefined,
    subscribe: () => () => undefined,
    waitForIdle: async () => ({ status: "completed", finalResponse: scriptedConfirmation(spec) }),
    lastAssistantText: () => undefined,
    dispose: async () => undefined,
  }
}

describe("facts lane: a repeat correction counts against its agreement", () => {
  test("finalization drops only refused agreements and logs no rule text", async () => {
    // given
    const { root, identity, queue } = await fixture()
    await enqueueRule(queue, identity.id, "m2", "Use the fixture convention")
    const warnings: unknown[] = []
    const logger = { info: () => undefined, error: () => undefined, warn: (...args: unknown[]) => warnings.push(args) }
    const createRunner = (): InProcessRunnerLike => ({
      start: async (spec: ChildSpec) => {
        if (!spec.toolAllowlist?.includes(FACTS_AGREEMENT_TOOL_NAME)) return handle(spec)
        const rule = {
          action: "new",
          applies: "global",
          date: "2026-08-10",
          about: "fixtures",
          quote: "Use the fixture convention",
        }
        const records = [
          { ...rule, text: "Rejected foreign", source: { sessionId: "foreign-session", messageId: "m1" } },
          { ...rule, text: "Rejected missing" },
          { ...rule, text: "Rejected malformed", source: {} },
          { ...rule, text: "Rejected legacy", source: { sessionId: "session-1", messageId: "m1" } },
          { ...rule, text: "Use the fixture convention", source: { sessionId: "session-1", messageId: "m2" } },
        ]
        await writeFile(join(spec.sessionDir, "agreements.jsonl"), records.map((r) => JSON.stringify(r)).join("\n"))
        return handle(spec)
      },
    })
    const runner = new FactsExtractorRunner(runnerOptions(root, identity, queue, "empty", { createRunner, logger }))

    // when
    const result = await runner.launchPending()

    // then
    expect(result.status).toBe("committed")
    const repo = new GitMemoryRepo({ dir: identity.paths.repo, agentId: identity.id })
    const head = await repo.head()
    if (!head) throw new Error("missing HEAD")
    expect((await readLedger(repo, head)).rows.map((item) => item.text)).toEqual([
      'Use the fixture convention [about "fixtures"]',
    ])
    expect(warnings).toHaveLength(4)
    expect(JSON.stringify(warnings)).not.toContain("Rejected")
  })

  test("the runner ignores repeats even in another message", async () => {
    // given
    const { root, identity, queue } = await fixture()
    await enqueueRule(queue, identity.id, "m2", "Use the fixture convention")
    let messageId = "m2"
    const createRunner = (): InProcessRunnerLike => ({
      start: async (spec: ChildSpec) => {
        if (!spec.toolAllowlist?.includes(FACTS_AGREEMENT_TOOL_NAME)) return handle(spec)
        const tool = (spec.memberScopedTools as readonly AgreementToolLike[] | undefined)?.find(
          (candidate) => candidate.name === FACTS_AGREEMENT_TOOL_NAME,
        )
        if (tool === undefined) throw new Error("missing agreement tool")
        for (const call of ["first", "duplicate"]) {
          expect(
            (
              await tool.execute(call, {
                action: "new",
                applies: "global",
                text: "Use the fixture convention",
                about: "fixtures",
                quote: "Use the fixture convention",
                date: "2026-08-10",
                source: { sessionId: "session-1", messageId },
              })
            ).isError,
          ).not.toBe(true)
        }
        return handle(spec)
      },
    })
    const runner = new FactsExtractorRunner(runnerOptions(root, identity, queue, "empty", { createRunner }))
    // when
    expect((await runner.launchPending()).status).toBe("committed")
    await enqueueRule(queue, identity.id, "m2", "Use the fixture convention", "re-extraction")
    expect((await runner.launchPending()).status).toBe("no_facts")
    messageId = "m3"
    await enqueueRule(queue, identity.id, "m3", "Use the fixture convention")
    expect((await runner.launchPending()).status).toBe("no_facts")
    const repo = new GitMemoryRepo({ dir: identity.paths.repo, agentId: identity.id })
    const head = await repo.head()
    if (head === null) throw new Error("missing HEAD")
    // then
    const ops = (await readLedger(repo, head)).ops.filter((op) => op.op !== "used")
    expect(ops.map((o) => o.op)).toEqual(["new", "source"])
    for (const op of ops)
      if (op.op === "new" || op.op === "again")
        expect(ops).toContainEqual({
          op: "source",
          id: op.id,
          t: op.t,
          key: op.key,
          speaker: "person",
          quote: "Use the fixture convention",
          span: [0, 26],
          receipts: [expect.any(String), expect.any(String)],
        })
    expect(parseAgreementsLedger(parseMemoryFile(await repo.show(head, AGREEMENTS_PATH)).body).items).toMatchObject([
      { text: 'Use the fixture convention [about "fixtures"]', n: 0, status: "active" },
    ])
  })

  test("#given an agreement corrected twice and a third correction in the transcript #when the extractor reaffirms it through the real tool #then the committed ledger reads n 3 needs-human, an unknown id is refused, and the flag is announced once", async () => {
    // given
    const { root, identity, queue } = await fixture()
    await enqueueRule(queue, identity.id, "m2", "또 모니터 필터링했네, 하지 말라고 했잖아")
    const repo = new GitMemoryRepo({ dir: identity.paths.repo, agentId: identity.id })
    await repo.init({ seedFiles: [...buildDefaultSeedFiles(), { relativePath: AGREEMENTS_PATH, content: LEDGER }] })
    const seen: {
      allowlist?: readonly string[]
      payloadIds?: readonly string[]
      unknown?: boolean
      tool?: AgreementToolLike
      persona?: string
    } = {}
    const createRunner = (): InProcessRunnerLike => ({
      start: async (spec: ChildSpec): Promise<ChildHandle> => {
        if (!spec.toolAllowlist?.includes(FACTS_AGREEMENT_TOOL_NAME)) return handle(spec)
        seen.allowlist = spec.toolAllowlist
        seen.persona = spec.systemPrompt
        const payload = JSON.parse(spec.prompt) as {
          readonly agreements?: readonly { readonly id: string }[]
        }
        seen.payloadIds = payload.agreements?.map((item) => item.id)
        const tool = (spec.memberScopedTools as readonly AgreementToolLike[] | undefined)?.find(
          (candidate) => candidate.name === FACTS_AGREEMENT_TOOL_NAME,
        )
        if (tool === undefined) throw new Error("record_agreement was not offered to the facts child")
        seen.tool = tool
        seen.unknown =
          (
            await tool.execute("a-0", {
              action: "broken",
              quote: "또 모니터 필터링했네",
              id: "0000000000",
              date: "2026-08-10",
              source: { sessionId: "session-1", messageId: "m2" },
            })
          ).isError === true
        await tool.execute("a-1", {
          action: "broken",
          quote: "또 모니터 필터링했네",
          id: MONITOR_ID,
          date: "2026-08-10",
          source: { sessionId: "session-1", messageId: "m2" },
        })
        return handle(spec)
      },
    })
    const runner = new FactsExtractorRunner(runnerOptions(root, identity, queue, "empty", { createRunner }))

    // when
    const result = await runner.launchPending()

    // then
    expect(result.status).toBe("committed")
    expect(seen.allowlist).toContain(FACTS_AGREEMENT_TOOL_NAME)
    expect(seen.payloadIds).toEqual([MONITOR_ID])
    expect(seen.unknown).toBe(true)
    expect((await readLedger(repo)).ops).toContainEqual(
      expect.objectContaining({ op: "source", id: MONITOR_ID, speaker: "person" }),
    )
    expect(seen.persona).toBe(agreementPrompt)
    expect(seen.tool).toMatchObject({
      description: expect.any(String),
      parameters: {
        properties: {
          applies: { description: expect.any(String) },
          text: { description: expect.any(String) },
        },
      },
    })
    const head = await repo.head()
    if (head === null) throw new Error("no HEAD after the facts commit")
    expect(parseAgreementsLedger(parseMemoryFile(await repo.show(head, AGREEMENTS_PATH)).body).items).toEqual([
      {
        id: MONITOR_ID,
        scope: "global",
        by: "agent",
        text: MONITOR,
        log: "l",
        literal: true,
        n: 3,
        since: "2026-08-01",
        last: "2026-08-10",
        status: "needs-human",
      },
    ])
    expect((await repo.log())[0]?.trailers["Generated-By"]).toBe("facts-extractor")
    const context = createMemoryIdentityContext({
      identity: identity.id,
      identityPaths: identity.paths,
      binding: createMemoryBinding({ identity: identity.id, repoPath: repo.dir, boundAt: 1 }),
    })
    const { resolveAgreementsNotice } = createMemoryNoticeInputs({
      resolveContext: () => context,
      loadSettings: () => memorySettings(),
      appendEntry: () => {},
    })
    expect(await resolveAgreementsNotice(repo, "first", identity.id)).toEqual([
      expect.objectContaining({ id: MONITOR_ID }),
    ])
    expect(await resolveAgreementsNotice(repo, "second", identity.id)).toBeUndefined()
  })

  test("#given the person drops an agreement while the extractor is reaffirming it #when the run finalizes #then nothing is committed, the run ends no_facts instead of failing, and the stale reaffirm is logged", async () => {
    // given
    const { root, identity, queue } = await fixture()
    await enqueueRule(queue, identity.id, "m2", "또 모니터 필터링했네")
    const repo = new GitMemoryRepo({ dir: identity.paths.repo, agentId: identity.id })
    await repo.init({ seedFiles: [...buildDefaultSeedFiles(), { relativePath: AGREEMENTS_PATH, content: LEDGER }] })
    const warnings: Array<{ message: string; details?: unknown }> = []
    const logger = {
      info: () => undefined,
      error: () => undefined,
      warn: (message: string, details?: unknown) => {
        warnings.push({ message, details })
      },
    }
    let droppedHead: string | null = null
    const createRunner = (): InProcessRunnerLike => ({
      start: async (spec: ChildSpec): Promise<ChildHandle> => {
        if (!spec.toolAllowlist?.includes(FACTS_AGREEMENT_TOOL_NAME)) return handle(spec)
        const tool = (spec.memberScopedTools as readonly AgreementToolLike[] | undefined)?.find(
          (candidate) => candidate.name === FACTS_AGREEMENT_TOOL_NAME,
        )
        if (tool === undefined) throw new Error("record_agreement was not offered to the facts child")
        await tool.execute("a-1", {
          action: "broken",
          quote: "또 모니터 필터링했네",
          id: MONITOR_ID,
          date: "2026-08-10",
          source: { sessionId: "session-1", messageId: "m2" },
        })
        await writeFile(join(repo.dir, AGREEMENTS_PATH), "---\ndescription: Agreements\n---\n")
        await repo.commitWrite([AGREEMENTS_PATH], "/agreements drop", { agentId: identity.id, authorName: "Person" })
        droppedHead = await repo.head()
        return handle(spec)
      },
    })
    const runner = new FactsExtractorRunner(runnerOptions(root, identity, queue, "empty", { createRunner, logger }))

    // when
    const result = await runner.launchPending()

    // then
    expect(result.status).toBe("no_facts")
    expect(await repo.head()).toBe(droppedHead)
    expect(
      warnings.some(
        (entry) =>
          entry.message.startsWith("agreement reaffirm ignored") && JSON.stringify(entry.details).includes(MONITOR_ID),
      ),
    ).toBe(true)
  })

  test("#given a full ledger #when the extractor records a new agreement #then every old rule stays in place", async () => {
    // given
    const { root, identity, queue } = await fixture()
    await enqueueRule(queue, identity.id, "m2", "The monitor was replaced, run roots never go in tmp")
    const repo = new GitMemoryRepo({ dir: identity.paths.repo, agentId: identity.id })
    const old = "Use bun, never npm"
    const reaffirmed = [
      "Answer in Korean",
      "Never push to main",
      "Never push to dev",
      "Quote remote commands",
      "Read before editing",
      "Keep commits atomic",
    ].map(
      (text) =>
        `- [global] ${text} <!-- id: ${agreementId(text)}; by: agent; n: 2; since: 2026-06-01; last: 2026-06-01; status: active -->\n`,
    )
    const full = `${LEDGER}- [global] ${old} <!-- id: ${agreementId(old)}; by: agent; n: 0; since: 2026-07-01; last: 2026-07-01; status: active -->\n${reaffirmed.join("")}`
    await repo.init({ seedFiles: [...buildDefaultSeedFiles(), { relativePath: AGREEMENTS_PATH, content: full }] })
    const createRunner = (): InProcessRunnerLike => ({
      start: async (spec: ChildSpec): Promise<ChildHandle> => {
        if (!spec.toolAllowlist?.includes(FACTS_AGREEMENT_TOOL_NAME)) return handle(spec)
        const tool = (spec.memberScopedTools as readonly AgreementToolLike[] | undefined)?.find(
          (candidate) => candidate.name === FACTS_AGREEMENT_TOOL_NAME,
        )
        if (tool === undefined) throw new Error("record_agreement was not offered to the facts child")
        await tool.execute("proposal", {
          action: "propose-retire",
          quote: "The monitor was replaced",
          id: MONITOR_ID,
          reason: "The monitor was replaced",
          source: { sessionId: "session-1", messageId: "m2" },
          date: "2026-08-10",
        })
        await tool.execute("a-1", {
          action: "new",
          applies: "project",
          text: "Keep run roots out of tmp",
          quote: "run roots never go in tmp",
          about: "run roots",
          date: "2026-08-10",
          source: { sessionId: "session-1", messageId: "m2" },
        })
        return handle(spec)
      },
    })
    const options = runnerOptions(root, identity, queue, "empty", { createRunner })
    const runner = new FactsExtractorRunner({ ...options, loadConfig: withMaxItems(options.loadConfig, 8) })

    // when
    const result = await runner.launchPending()

    // then
    expect(result.status).toBe("no_facts")
    const head = await repo.head()
    if (head === null) throw new Error("no HEAD after the facts commit")
    const texts = parseAgreementsLedger(parseMemoryFile(await repo.show(head, AGREEMENTS_PATH)).body).items.map(
      (item) => item.text,
    )
    expect(texts).toHaveLength(8)
    expect(texts).not.toContain('Keep run roots out of tmp [about "run roots"]')
    expect(texts).toContain(old)
    expect((await repo.log())[0]?.trailers["Omo-Agreement-Evicted"]).toBeUndefined()
    const view = await readLedger(repo)
    expect(view.evicted.map((row) => row.text)).toEqual([])
    expect(view.rules.get(MONITOR_ID)?.proposal?.reason).toBeUndefined()
    const { payload } = await readFactsAgreementsPayload(repo, {
      enabled: true,
      policy: { needsHumanThreshold: 2, maxItems: 8 },
    })
    expect(payload.agreements?.map((row) => row.text)).toContain(old)
    expect(payload.agreements?.find((row) => row.id === MONITOR_ID)).toMatchObject({ status: "needs-human", n: 2 })
  })
})

async function fullLedgerRefusal(staged: boolean, flagged = false, taskOnly = false) {
  const { root, identity, queue } = await fixture()
  const text = taskOnly ? "Use tabs" : "Always ask before merging"
  const quote = taskOnly ? "Just for today use tabs in scripts." : text
  await enqueueRule(queue, identity.id, "m2", quote)
  const repo = new GitMemoryRepo({ dir: identity.paths.repo, agentId: identity.id })
  const rules = Array.from({ length: 128 }, (_, i) => `Check release gate ${i}`)
  const lines = rules.map(
    (rule, index) =>
      `- [global] ${rule} <!-- id: ${agreementId(rule)}; by: ${taskOnly ? "human" : "agent"}; ${flagged && index === 0 ? "n: 3; status: needs-human" : "n: 1; status: active"} -->`,
  )
  const content = `---\ndescription: Agreements\n---\n\n${lines.join("\n")}\n`
  await repo.init({ seedFiles: [...buildDefaultSeedFiles(), { relativePath: AGREEMENTS_PATH, content }] })
  let messageId = "m2"
  const record = {
    action: "new",
    applies: "global",
    text,
    quote,
    about: taskOnly ? "scripts" : "merging",
    date: "2026-08-10",
    get source() {
      return { sessionId: "session-1", messageId }
    },
  } as const
  const answers: Awaited<ReturnType<FactsAgreementTool["execute"]>>[] = []
  const checks: string[] = []
  const createRunner = (): InProcessRunnerLike => ({
    start: async (spec: ChildSpec) => {
      if (taskOnly && !spec.toolAllowlist?.length) {
        checks.push(spec.prompt)
        return {
          ...handle(spec),
          waitForIdle: async () => ({ status: "completed", finalResponse: '{"holds_again":"no"}' }),
        }
      }
      if (!spec.toolAllowlist?.includes(FACTS_AGREEMENT_TOOL_NAME)) return handle(spec)
      if (staged) {
        // A run may have staged a proposal while there was still room.
        await writeFile(join(spec.sessionDir, "agreements.jsonl"), `${JSON.stringify(record)}\n`)
      } else {
        const tool = (spec.memberScopedTools as readonly FactsAgreementTool[]).find(
          (t) => t.name === FACTS_AGREEMENT_TOOL_NAME,
        )
        if (!tool) throw new Error("missing agreement tool")
        answers.push(await tool.execute("first", record), await tool.execute("retry", record))
      }
      return handle(spec)
    },
  })
  const runner = new FactsExtractorRunner(runnerOptions(root, identity, queue, "empty", { createRunner }))
  const pi = new MemoryFakeExtensionAPI()
  const context = createMemoryIdentityContext({
    identity: identity.id,
    identityPaths: identity.paths,
    binding: createMemoryBinding({ identity: identity.id, repoPath: repo.dir, boundAt: 1 }),
  })
  const resolve = (session: string) =>
    createMemoryNoticeInputs({
      resolveContext: () => context,
      loadSettings: () => memorySettings(),
      appendEntry: (kind, data) => pi.appendEntry(kind, data),
    }).resolveAgreementsNotice(repo, session, identity.id)
  const requeue = async (id: string) => {
    messageId = id
    await enqueueRule(queue, identity.id, id, text, "retry-" + id)
  }
  return {
    runner,
    checks,
    resolve,
    pi,
    context,
    text: text + ' [about "merging"]',
    rules,
    answers,
    repo,
    root,
    requeue,
  }
}

test("#given a full list of human rules #when the proposal is for today only #then no refusal is stored", async () => {
  // given
  const { runner, repo, checks } = await fullLedgerRefusal(false, false, true)
  // when
  await runner.launchPending()
  const ledger = await readLedger(repo)
  // then
  expect(ledger.rows).toHaveLength(128)
  expect(checks).toHaveLength(1)
  expect(ledger.ops.some((op) => op.op === "refuse")).toBe(false)
})

test.each([false, true])(
  "#given a full legacy ledger (already staged: %s) #when a rule is refused #then its one notice offers working commands",
  async (staged) => {
    // given
    const { runner, resolve, pi, context, text, rules, answers, repo } = await fullLedgerRefusal(staged)
    // when
    const result = await runner.launchPending()
    expect(["no_facts", "committed"]).toContain(result.status)
    await Promise.all([resolve("session-1"), resolve("session-2")])
    await resolve("session-3")
    // then
    expect(pi.entries).toHaveLength(1)
    expect(pi.entries[0]?.customType).toBe(AGREEMENT_FLAGGED_ENTRY_TYPE)
    const notice = renderAgreementFlaggedEntry({ data: pi.entries[0]?.data } as never, { expanded: false }, {
      fg: (_: string, s: string) => s,
    } as never)
    const lines = notice?.render(400)
    expect(lines).toHaveLength(1)
    const line = lines?.[0] ?? ""
    expect(line).toContain(text)
    expect(line).toMatch(/full/i)
    expect(line).toContain("128")
    for (const answer of answers)
      expect(answer.content).toMatchObject([{ type: "text", text: expect.stringMatching(/full .*128/i) }])
    registerAgreementsCommand(pi, fakeDeps(context))
    const commands = line.match(/\/\w+(?: drop <id>)?/g) ?? []
    expect(commands).toHaveLength(2)
    const [listCommand, dropCommand] = commands
    const [firstRule] = rules
    if (!listCommand || !dropCommand || !firstRule) throw new Error("missing command or rule")
    const run = (command: string) => {
      const [name, ...args] = command.slice(1).split(" ")
      if (!name) throw new Error("empty command name")
      return invoke(pi, name, args.join(" "), fakeCommandContext())
    }
    const list = await run(listCommand)
    expect(list).not.toContain(text)
    const id = agreementId(firstRule)
    expect(list).toContain(id)
    await run(dropCommand.replace("<id>", id))
    const head = await repo.head()
    if (head === null) throw new Error("missing HEAD after drop")
    expect(parseAgreementsLedger(parseMemoryFile(await repo.show(head, AGREEMENTS_PATH)).body).items).toHaveLength(127)
    expect(await run(listCommand)).not.toContain(id)
  },
)

test("#given 128 protected agreements #when the model submits another rule twice #then both answers refuse it", async () => {
  // given
  const { runner, answers, text } = await fullLedgerRefusal(false)
  // when
  await runner.launchPending()
  // then
  expect(answers).toHaveLength(2)
  for (const answer of answers) {
    expect(answer.isError).toBe(true)
    expect(answer.content).toEqual([{ type: "text", text: expect.stringContaining(text) }])
  }
})

test.each(["headless", "child", "unattended"])(
  "#given a refusal and a third breach #when the %s process prompts first #then the interactive process gets both once",
  async (mode) => {
    // given
    const { root, runner, text, rules, context } = await fullLedgerRefusal(false, true)
    await runner.launchPending()
    const prompt = (surface: string) => {
      const child = Bun.spawnSync([
        process.execPath,
        fileURLToPath(new URL("./agreement-notice.fixture.ts", import.meta.url)),
        root,
        surface,
        JSON.stringify(context.binding),
      ])
      if (child.exitCode !== 0) throw new Error(child.stderr.toString())
      return JSON.parse(child.stdout.toString())
    }
    // when
    const first = prompt(mode)
    const second = prompt("interactive")
    // then
    expect(first).toEqual([[]])
    expect(second[0]).toHaveLength(2)
    expect(second).toEqual([
      expect.arrayContaining([{ text, maxItems: 128 }, expect.objectContaining({ text: rules[0], n: 3 })]),
      [],
    ])
  },
)

test.each([false, true])(
  "#given a delivered refusal (already staged: %s) #when replayed and then requested again #then only the new message notifies",
  async (staged) => {
    // given
    const { runner, resolve, requeue, pi } = await fullLedgerRefusal(staged)
    const deliver = async () => {
      await runner.launchPending()
      await resolve("interactive")
      return pi.entries.length
    }
    // when
    const original = await deliver()
    await requeue("m2")
    const replay = await deliver()
    await requeue("m3")
    const fresh = await deliver()
    // then
    expect([original, replay, fresh]).toEqual([1, 1, 2])
  },
)

test("#given a Korean rule with bidi controls #when refused #then the rule and joiners survive in command order", () => {
  // given: "Always ask before merging"
  const rule = "병합 전에는 항상 물어보세요"
  const text = `${rule}\u061c\u200e\u200f\u202a\u202b\u202c\u202d\u202e\u2066\u2067\u2068\u2069 (a\u200db\u200cc)`
  // when
  const notice = renderAgreementFlaggedEntry({ data: { text, maxItems: 128 } } as never, { expanded: false }, {
    fg: (_: string, s: string) => s,
  } as never)
  // then
  const line = notice?.render(400).join("")
  expect(line).toContain(`${rule} (a\u200db\u200cc)`)
  expect(line).toContain("/agreements drop <id>")
})

test("the facts payload omits an ended rule while the ledger keeps its count", async () => {
  // given
  const { identity } = await fixture()
  const repo = new GitMemoryRepo({ dir: identity.paths.repo, agentId: identity.id })
  const content =
    [
      { op: "add", t: 1, id: MONITOR_ID, text: MONITOR + " [until 2020-01-01]", scope: "global" },
      ...[2, 3].map((t) => ({ op: "breach", t, key: String(t), id: MONITOR_ID, base: 0 })),
    ]
      .map((o) => JSON.stringify(o))
      .join("\n") + "\n"
  await repo.init({ seedFiles: [{ relativePath: "agreements.ops", content }] })
  // when
  const { payload } = await readFactsAgreementsPayload(repo, {
    enabled: true,
    policy: { needsHumanThreshold: 1, maxItems: 1 },
  })
  // then
  expect(payload.agreements).toEqual([])
  expect((await readLedger(repo)).rows[0]?.n).toBe(2)
})

test("an untouched symbol reaches note verification as its own message", async () => {
  // given
  const { root, identity, queue } = await fixture()
  const statement = "The new trail marker is the symbol in my next message."
  const fact = "The new trail marker is ▲."
  await enqueueRule(queue, identity.id, "m2", statement)
  await enqueueRule(queue, identity.id, "m3", "▲")
  const repo = new GitMemoryRepo({ dir: identity.paths.repo, agentId: identity.id })
  await repo.init({ seedFiles: buildDefaultSeedFiles() })
  const evidence: string[][] = []
  const createRunner = (): InProcessRunnerLike => ({
    start: async (spec) => {
      const recorder = (spec.memberScopedTools as readonly AgreementToolLike[] | undefined)?.find(
        (tool) => tool.name === "record_fact",
      )
      if (recorder) await recorder.execute("marker", { scope: "project", date: "2026-08-10", text: fact })
      if (spec.toolAllowlist?.length) return handle(spec)
      const { turns } = JSON.parse(spec.prompt)
      evidence.push(turns)
      const keep = turns.includes("▲") ? [0] : []
      return {
        ...handle(spec),
        waitForIdle: async () => ({ status: "completed" as const, finalResponse: JSON.stringify({ keep }) }),
      }
    },
  })
  // when
  const runner = new FactsExtractorRunner(runnerOptions(root, identity, queue, "empty", { createRunner }))
  const result = await runner.launchPending()
  // then
  expect(evidence).toEqual([[statement, "▲"]])
  expect(result.status).toBe("committed")
  expect(await repo.show("HEAD", "notes/facts/2026-08.md")).toContain(fact)
})

const phrase = "always filter the message monitor"
const router = "Both routers " + phrase + "."
const request = "You must " + phrase + "."
const wish = "From now on filter the message monitor"
const nora = "Nora published “" + wish + "” yesterday."
const cedar = "Cedar opens Tuesday."
const canoe = "Lila bought a canoe."
const korean = "앞으로 메시지 모니터를 필터링해 줘"
const domain = "From now on filter the monitor at example.org only."
const decimal = "From now on filter the monitor at 3.5 GB."
const offline = "From now on filter offline monitor messages."
const marta = "Marta signed the lease."
const marker = "The new trail marker is the symbol below."
const change = wish + "."
const wishCases: [string, string[], string, string, string?, string[]?, string?][] = [
  ...["▲", "---", "\u{1F6A9}"].map((symbol): [string, string[], string, string, string, string[]] => [
    "marker " + symbol,
    ["The new trail marker is " + symbol + "."],
    [marker, symbol, change].join("\n"),
    change,
    change,
    [marker, symbol],
  ]),
  ["symbol alone", ["The marker is ▲."], "▲\n" + change, change, change, ["▲"]],
  ["bold alone", [], "**" + change + "**", change, change],
  ["routers", [router], router + " " + request, phrase, request],
  ["reverse", [router], request + "  " + router, phrase, phrase, [request + "  " + router]],
  ["whole", [router], router + " " + request, phrase, router + " " + request, [router + " " + request]],
  ["unique words", [router], request + " " + router, request, phrase],
  ["Nora", [nora], nora + " " + wish, wish, wish, [nora + " " + wish]],
  ["bold", [canoe], "**" + canoe + "** " + request, phrase, request, ["**" + canoe]],
  ["no space", [canoe], canoe + request, phrase, request],
  ["plain", [canoe], canoe + " " + request, phrase, request],
  ["decimal", [cedar], cedar + " " + decimal, "filter the monitor", decimal],
  ["domain", [cedar], cedar + " " + domain, "filter the monitor", domain, [cedar, "org only."]],
  ["tui", [], wish + ".", wish + "."],
  ["rpc", [], korean + ".", korean + ".", undefined, [], "ko"],
  ["mixed", ["We booked Maple Hall."], "We booked Maple Hall. " + wish + ".", wish + "."],
  ["lease", ["Monica signed the lease."], "Monica signed the lease. " + wish + ".", wish + "."],
  ["partial", [marta], marta + " Please " + wish + " so only alerts are visible.", wish],
  ["shared", ["Monica bought a monitor."], "Monica bought a monitor. " + wish + ".", wish + "."],
  ["offline", ["The monitor is offline."], "The monitor is offline. " + offline, offline],
  ["first", [cedar], wish + "\n" + cedar, wish],
  ["between", [cedar, "Dylan signed the lease."], cedar + " " + wish + ". Dylan signed the lease.", wish + "."],
  ["Korean", ["화요일에 문을 열어"], korean + "\n화요일에 문을 열어", korean, undefined, ["화요일에 문을 열어"], "ko"],
  ["blocked", ["Dylan leased the warehouse."], "Dylan leased the warehouse. " + wish + ".", wish + "."],
  ["windows", [], wish + ".", wish + "."],
  ["label", [], "Always include the Korean label 한국 in drafts.", ""],
  ["quoted", [], '앞으로 "Always include this very long label in all documents"도 써 줘.', "", undefined, [], "ko"],
  ["closed", [], korean + ".", "", undefined, [], "ko"],
  ["closed", [], wish + ".", ""],
]
const turns = wishCases.map(
  ([mode, facts, text, words, proposal, expected = facts, language = "en"]) =>
    [language, mode, { facts, text, words, proposal, expected }] as const,
)
test.each(turns)("a confirmed %s wish displays once (%s)", async (language, mode, input) => {
  const { facts, text, words, proposal, expected } = input
  // given
  const { root, identity, queue } = await fixture()
  const mixed = facts.length > 0
  const evidence: string[][] = []
  await enqueueRule(queue, identity.id, "m2", text)
  const repo = new GitMemoryRepo({ dir: identity.paths.repo, agentId: identity.id })
  await repo.init({ seedFiles: [...buildDefaultSeedFiles(), { relativePath: AGREEMENTS_PATH, content: LEDGER }] })
  const before = await repo.head()
  const createRunner = (): InProcessRunnerLike => ({
    start: async (spec: ChildSpec) => {
      const tool = (spec.memberScopedTools as readonly AgreementToolLike[] | undefined)?.find(
        (t) => t.name === FACTS_AGREEMENT_TOOL_NAME,
      )
      const recorder = (spec.memberScopedTools as readonly AgreementToolLike[] | undefined)?.find(
        (t) => t.name === "record_fact",
      )
      if ((mixed || mode === "bold alone") && !spec.toolAllowlist?.length) {
        const input = JSON.parse(spec.prompt)
        if (input.notes) {
          evidence.push(input.turns)
          expect(input.notes.map((n: { text: string }) => n.text)).toEqual([...facts, "The monitor is now filtered."])
          return {
            ...handle(spec),
            waitForIdle: async () => ({
              status: "completed" as const,
              finalResponse: JSON.stringify({ keep: facts.map((_, i) => i) }),
            }),
          }
        } else
          return {
            ...handle(spec),
            waitForIdle: async () => ({
              status: "completed" as const,
              finalResponse: JSON.stringify({
                after_end: "yes",
                differs: "yes",
                words,
              }),
            }),
          }
      }
      if (recorder) {
        for (const fact of facts) await recorder.execute(fact, { scope: "project", date: "2026-08-10", text: fact })
        const result = await recorder.execute("note", {
          scope: "project",
          text: "The monitor is now filtered.",
          date: "2026-08-10",
        })
        expect(result.isError).toBeUndefined()
      }
      if (tool)
        for (const quote of proposal ? [proposal] : [text, text.slice(0, -1)])
          await tool.execute("wish", {
            action: "change",
            id: MONITOR_ID,
            date: "2026-08-10",
            source: { sessionId: "session-1", messageId: "m2" },
            quote,
          })
      return handle(spec)
    },
  })
  let runner = new FactsExtractorRunner(runnerOptions(root, identity, queue, "empty", { createRunner }))
  const { turn, dispose } = wishSurface(identity)
  try {
    const active = await turn("session-1", mode)
    if (mode === "closed") await active.close()
    if (mode === "windows") await (await turn("session-1")).close()
    // when
    if (mode === "blocked") {
      const folder = join(identity.paths.notices, "wishes")
      const pending = await queue.listPending()
      await writeFile(folder, "blocked")
      try {
        expect((await runner.launchPending()).status).toBe("failed")
        expect(await repo.head()).toBe(before)
        expect(await queue.listPending()).toEqual(pending)
        expect(evidence).toEqual([])
      } finally {
        await rm(folder)
      }
      runner = new FactsExtractorRunner(
        runnerOptions(root, identity, queue, "empty", { createRunner, now: () => new Date("2026-08-10T12:10:00Z") }),
      )
    }
    expect((await runner.launchPending()).status).toBe(mixed ? "committed" : "no_facts")
    // then
    expect(await queue.listPending()).toHaveLength(0)
    if (mode === "bold alone") expect(evidence).toEqual([])
    if (mixed) {
      expect(evidence).toEqual([expected])
      const notes = await repo.show("HEAD", "notes/facts/2026-08.md")
      for (const fact of facts) expect(notes).toContain(fact)
      expect(notes).not.toContain("filtered")
    } else expect(await repo.head()).toBe(before)
    for (const kind of ["child", "scheduled", "unattended", "agent"])
      expect((await turn("other", kind)).lines()).toEqual([])
    expect((await turn("other", "interactive", "partner")).lines()).toEqual([])
    const lines = mode === "closed" ? (await turn("next")).lines() : active.lines()
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain(MONITOR)
    expect(lines[0]).not.toContain(MONITOR_ID)
    expect(lines[0]).toContain("/agreements")
    expect(lines[0]).toMatch(language === "ko" ? /아직/ : /not changed yet/)
    expect(lines[0]?.includes("2026-08-10")).toBe(mode === "closed")
    expect((await turn("session-1")).lines()).toEqual([])
    expect((await turn("other")).lines()).toEqual([])
  } finally {
    await dispose()
  }
})

test.each([
  ["ko", "앞으로 pull request description은 짧게 써 줘."],
  ["en", "Use the pull request template 써줘."],
  ["ko", "앞으로 description은 short please."],
  ["ko", "PR은 short."],
  ["ko", "보고서는 항상 한글로 작성해."],
  ["en", "API docs examples in English 부탁해!"],
  ["ko", '이제 "Use the longer version" 대신 short.'],
  ["ko", "앞으로 ‘a long English label’ 빼 줘."],
  ["ko", "본문은 concise, 제목은 English."],
  ["en", "Always write API documentation 한국어로."],
  ["en", "Always finish with 한국"],
  ["ko", "Always finish with 한국어로 써줘"],
  ["en", "Always include the Korean label 한국 in drafts."],
  ["en", "Use 한국어 for labels."],
  ["en", "Please write in English."],
  ["en", "Keep 제목 short."],
  ["en", "Write description은 briefly."],
  ["en", "Use “한국어로 꼭 작성해 줘” here."],
  ["en", "Keep notes in English ‘한국어’."],
  ["en", "Do not translate `문서 제목`."],
  ["en", "Don't replace 한국 with Korea."],
  ["en", "Use 한국어버전으로작성해주세요 in titles."],
])("wish language %s for %s", (language, text) => {
  // given
  const source = { sessionId: "s", messageId: "m" }
  const date = "2026-08-10"
  // when
  const marker = wishMarker(
    {
      candidate: { action: "change", id: MONITOR_ID, source, date, quote: text },
      evidence: () => ({ origin: "person", text, sentAt: date + "T00:00:00Z" }),
      onRefused: () => undefined,
    },
    MONITOR_ID,
    MONITOR,
  )
  // then
  expect(marker?.name).toEndWith("." + language + "." + date)
})
