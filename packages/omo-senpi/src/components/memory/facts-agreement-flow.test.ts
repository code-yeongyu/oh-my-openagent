import { describe, expect, test } from "bun:test"
import { unlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

import {
  AGREEMENTS_PATH,
  GitMemoryRepo,
  agreementId,
  agreementItemsOf,
  buildDefaultSeedFiles,
  consumeAgreementsNoticeDelta,
  loadFactsPersona,
  readAgreementsAt,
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
import { withFactsWriterLock } from "./facts-batch-apply"
import type { FactsAgreementTool } from "./facts-agreement-tool"
import { FACTS_AGREEMENT_TOOL_NAME } from "./facts-agreement-tool"
import type { FactsExtractorRunnerOptions } from "./facts-runner-types"
import { enqueue, fixture, runnerOptions, runLedgers, FactsExtractorRunner } from "./facts-runner.test-support"

const MONITOR = "Never filter the message monitor output"
const MONITOR_ID = agreementId(MONITOR)
const LEDGER = `---\ndescription: Agreements\n---\n\n- [global] ${MONITOR} <!-- id: ${MONITOR_ID}; by: agent; n: 2; since: 2026-08-01; last: 2026-08-09; status: active -->\n`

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
    effectiveModel: () => undefined,
    steer: async () => undefined,
    followUp: async () => undefined,
    abort: async () => undefined,
    subscribe: () => () => undefined,
    waitForIdle: async () => ({ status: "completed", finalResponse: "" }),
    lastAssistantText: () => undefined,
    dispose: async () => undefined,
  }
}

describe("facts lane: a repeat correction counts against its agreement", () => {
  test.each([
    ["foreign", { sessionId: "foreign-session", messageId: "m1" }],
    ["missing", undefined],
  ] as const)(
    "finalization refuses a %s source identity in a fresh extraction",
    async (_kind, source) => {
      const { root, identity, queue } = await fixture()
      const createRunner = (): InProcessRunnerLike => ({
        start: async (spec: ChildSpec) => {
          await writeFile(
            join(spec.sessionDir, "agreements.jsonl"),
            `${JSON.stringify({
              action: "new",
              applies: "global",
              text: "Use the fixture convention",
              date: "2026-08-10",
              source,
            })}\n`,
          )
          return handle(spec)
        },
      })
      const runner = new FactsExtractorRunner(runnerOptions(root, identity, queue, "empty", { createRunner }))
      expect((await runner.launchPending()).status).toBe("failed")
      const repo = new GitMemoryRepo({ dir: identity.paths.repo, agentId: identity.id })
      expect((await repo.log()).some((commit) => commit.trailers["Generated-By"] === "facts-extractor")).toBe(false)
    },
    30_000,
  )

  test("the runner journals distinct declarations without counting them and deduplicates replay", async () => {
    const { root, identity, queue } = await fixture()
    await enqueue(queue, identity, "session-1", "m2", "Use the fixture convention")
    let messageId = "m2"
    const createRunner = (): InProcessRunnerLike => ({
      start: async (spec: ChildSpec) => {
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
    expect((await runner.launchPending()).status).toBe("committed")
    await queue.enqueue({
      identity: identity.id,
      sessionId: "session-1",
      conversationId: "re-extraction",
      entries: [
        {
          kind: "user",
          text: "Use the fixture convention",
          captured_at: "2026-08-10T00:00:00.000Z",
          source_message_id: "m2",
          source_line_id: "m2:user",
        },
      ],
    })
    expect((await runner.launchPending()).status).toBe("no_facts")
    messageId = "m3"
    await enqueue(queue, identity, "session-1", "m3", "Use the fixture convention")
    expect((await runner.launchPending()).status).toBe("committed")
    const repo = new GitMemoryRepo({ dir: identity.paths.repo, agentId: identity.id })
    const head = await repo.head()
    if (head === null) throw new Error("missing HEAD")
    expect(agreementItemsOf(await readAgreementsAt(repo, head))).toMatchObject([
      { text: "Use the fixture convention", n: 0, status: "active" },
    ])
  }, 30_000)

  test("#given an agreement corrected twice and a third correction in the transcript #when the extractor reaffirms it through the real tool #then the committed ledger reads n 3 needs-human, an unknown id is refused, and the flag is announced once", async () => {
    // given
    const { root, identity, queue } = await fixture()
    await enqueue(queue, identity, "session-1", "m2", "또 모니터 필터링했네, 하지 말라고 했잖아")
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
        seen.allowlist = spec.toolAllowlist
        seen.persona = spec.systemPrompt
        const payload = JSON.parse(spec.prompt.slice(spec.prompt.indexOf("\n\n") + 2)) as {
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
              action: "reaffirm",
              id: "0000000000",
              date: "2026-08-10",
              source: { sessionId: "session-1", messageId: "m2" },
            })
          ).isError === true
        await tool.execute("a-1", {
          action: "reaffirm",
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
    expect(seen.persona).toBe(loadFactsPersona())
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
    expect(agreementItemsOf(await readAgreementsAt(repo, head))).toEqual([
      {
        id: MONITOR_ID,
        scope: "global",
        by: "agent",
        text: MONITOR,
        n: 3,
        since: "2026-08-01",
        last: "2026-08-10",
        at: expect.any(String),
        status: "needs-human",
      },
    ])
    expect((await repo.log())[0]?.trailers["Generated-By"]).toBe("facts-extractor")
    const notices = { noticesDir: identity.paths.notices, locksDir: identity.paths.locks }
    expect((await consumeAgreementsNoticeDelta(repo, notices)).map((item) => item.id)).toEqual([MONITOR_ID])
    expect(await consumeAgreementsNoticeDelta(repo, notices)).toEqual([])
  }, 30_000)

  test("#given the person drops an agreement while the extractor is reaffirming it #when the run finalizes #then nothing is committed, the run ends no_facts instead of failing, and the stale reaffirm is logged", async () => {
    // given
    const { root, identity, queue } = await fixture()
    await enqueue(queue, identity, "session-1", "m2", "또 모니터 필터링했네")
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
        const tool = (spec.memberScopedTools as readonly AgreementToolLike[] | undefined)?.find(
          (candidate) => candidate.name === FACTS_AGREEMENT_TOOL_NAME,
        )
        if (tool === undefined) throw new Error("record_agreement was not offered to the facts child")
        await tool.execute("a-1", {
          action: "reaffirm",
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
  }, 30_000)

  test("#given a full ledger #when the extractor records a new agreement #then the oldest unreaffirmed one is evicted and named in the facts commit", async () => {
    // given
    const { root, identity, queue } = await fixture()
    await enqueue(queue, identity, "session-1", "m2", "run roots never go in tmp")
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
        const tool = (spec.memberScopedTools as readonly AgreementToolLike[] | undefined)?.find(
          (candidate) => candidate.name === FACTS_AGREEMENT_TOOL_NAME,
        )
        if (tool === undefined) throw new Error("record_agreement was not offered to the facts child")
        await tool.execute("a-1", {
          action: "new",
          applies: "project",
          text: "Keep run roots out of tmp",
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
    expect(result.status).toBe("committed")
    const head = await repo.head()
    if (head === null) throw new Error("no HEAD after the facts commit")
    const items = agreementItemsOf(await readAgreementsAt(repo, head))
    expect((await runLedgers(identity))[0]?.applyRecovery).toMatchObject({ agreementLedgerVersion: 2 })
    expect(items.find((item) => item.text === old)).toMatchObject({ status: "retired", n: 0 })
    const texts = items.filter((item) => item.status !== "retired").map((item) => item.text)
    expect(texts).toHaveLength(8)
    expect(texts).toContain("Keep run roots out of tmp")
    expect(texts).not.toContain(old)
    expect((await repo.log())[0]?.trailers["Omo-Agreement-Evicted"]).toBe(agreementId(old))
  }, 30_000)
})

async function fullLedgerRefusal(staged: boolean, flagged = false) {
  const { root, identity, queue } = await fixture()
  const text = "Always ask before merging"
  await enqueue(queue, identity, "session-1", "m2", text)
  const repo = new GitMemoryRepo({ dir: identity.paths.repo, agentId: identity.id })
  const rules = Array.from({ length: 128 }, (_, i) => `Check release gate ${i}`)
  const lines = rules.map(
    (rule, index) =>
      `- [global] ${rule} <!-- id: ${agreementId(rule)}; by: agent; ${flagged && index === 0 ? "n: 3; status: needs-human" : "n: 1; status: active"} -->`,
  )
  const content = `---\ndescription: Agreements\n---\n\n${lines.join("\n")}\n`
  await repo.init({ seedFiles: [...buildDefaultSeedFiles(), { relativePath: AGREEMENTS_PATH, content }] })
  let messageId = "m2"
  const record = {
    action: "new",
    applies: "global",
    text,
    date: "2026-08-10",
    get source() {
      return { sessionId: "session-1", messageId }
    },
  } as const
  const answers: Awaited<ReturnType<FactsAgreementTool["execute"]>>[] = []
  const createRunner = (): InProcessRunnerLike => ({
    start: async (spec: ChildSpec) => {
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
    await queue.enqueue({
      identity: identity.id,
      sessionId: "session-1",
      conversationId: `retry-${id}`,
      entries: [
        {
          kind: "user",
          text,
          captured_at: "2026-08-10T00:00:00.000Z",
          source_message_id: id,
          source_line_id: `${id}:user`,
        },
      ],
    })
  }
  return { runner, resolve, pi, context, text, rules, answers, repo, root, requeue }
}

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
    expect(line).toContain(agreementId(text))
    expect(line).toMatch(/full/i)
    expect(line).toContain("128")
    for (const answer of answers) expect(answer.content).toEqual([{ type: "text", text: line }])
    registerAgreementsCommand(pi, fakeDeps(context))
    const commands = line.match(/\/\w+(?: retire <id>)?/g) ?? []
    expect(commands).toHaveLength(2)
    const [listCommand, retireCommand] = commands
    const [firstRule] = rules
    if (!listCommand || !retireCommand || !firstRule) throw new Error("missing command or rule")
    const run = (command: string) => {
      const [name, ...args] = command.slice(1).split(" ")
      if (!name) throw new Error("empty command name")
      return invoke(pi, name, args.join(" "), fakeCommandContext())
    }
    const list = await run(listCommand)
    expect(list).not.toContain(text)
    const id = agreementId(firstRule)
    expect(list).toContain(id)
    await run(retireCommand.replace("<id>", id))
    const head = await repo.head()
    if (head === null) throw new Error("missing HEAD after retirement")
    const items = agreementItemsOf(await readAgreementsAt(repo, head))
    expect(items.filter((item) => item.status !== "retired")).toHaveLength(127)
    expect(items.find((item) => item.id === id)).toMatchObject({ status: "retired", n: 1, text: firstRule })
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
    expect([first, second]).toEqual([
      [[]],
      [[{ text, maxItems: 128 }, expect.objectContaining({ text: rules[0], n: 3 })], []],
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
  const notice = renderAgreementFlaggedEntry({ data: { text, maxItems: 64 } } as never, { expanded: false }, {
    fg: (_: string, s: string) => s,
  } as never)
  // then
  const line = notice?.render(400).join("")
  expect(line).toContain(`${rule} (a\u200db\u200cc)`)
  expect(line).toContain("/agreements retire <id>")
})

test("#given an active rule #when the facts child proposes retirement #then the proposal survives a commit without changing the rule", async () => {
  const { root, identity, queue } = await fixture()
  await enqueue(queue, identity, "session-1", "m2", "The old monitor is gone.")
  const repo = new GitMemoryRepo({ dir: identity.paths.repo, agentId: identity.id })
  await repo.init({ seedFiles: [...buildDefaultSeedFiles(), { relativePath: AGREEMENTS_PATH, content: LEDGER }] })
  const reason = "Monitor removed; superseded by the dashboard"
  const createRunner = (): InProcessRunnerLike => ({
    start: async (spec: ChildSpec) => {
      const tool = (spec.memberScopedTools as readonly AgreementToolLike[] | undefined)?.find(
        (item) => item.name === FACTS_AGREEMENT_TOOL_NAME,
      )
      if (!tool) throw new Error("missing agreement tool")
      await tool.execute("propose", {
        action: "propose-retire",
        id: MONITOR_ID,
        reason,
        date: "2026-08-10",
        source: { sessionId: "session-1", messageId: "m2" },
      })
      return handle(spec)
    },
  })
  const runner = new FactsExtractorRunner(runnerOptions(root, identity, queue, "empty", { createRunner }))
  expect((await runner.launchPending()).status).toBe("committed")
  const items = agreementItemsOf(await readAgreementsAt(repo, "HEAD"))
  expect(items).toEqual([{ ...agreementItemsOf(LEDGER)[0], proposal: reason }])
})

test("retirement notices show the clean rule and a command for the person", () => {
  // given
  const text = "배포 전 \u001b[32m확인\u001b[0m\u202e"
  const id = agreementId(text)
  const rule = { id, text, n: 0, by: "agent" }
  const color = (_: string, value: string) => value
  const render = (extra: { proposal: string } | { cap: "evicted" }) => {
    const notice = renderAgreementFlaggedEntry({ data: { ...rule, ...extra } } as never, { expanded: false }, {
      fg: color,
      bg: color,
    } as never)
    return notice?.render(160).join("\n")
  }

  // when
  const proposal = render({ proposal: "이전\u202e 완료" })
  const retired = render({ cap: "evicted" })

  // then
  expect(proposal?.split("\n").map((line) => line.trim())).toContain("이전 완료")
  expect(proposal).toContain("/agreements retire " + id)
  expect(retired).toContain("/agreements restore " + id)
  for (const notice of [proposal, retired]) {
    // The notice box styles its title. The stored fields must be plain text.
    expect(notice?.split("\n").map((line) => line.trim())).toContain("배포 전 확인")
  }
})

test.each([
  [undefined, "retired", "present"],
  ["2026-06-21T00:00:00.000Z", "retired", "present"],
  ["2026-06-21T00:00:00.001Z", "retired", "present"],
  ["2026-06-21T00:00:00.002Z", "active", "present"],
  ["2026-06-21T00:00:00.002Z", "retired", "missing"],
  ["2026-06-21T00:00:00.002Z", "retired", "malformed"],
  ["2026-06-21T00:00:00.002Z", "retired", "legacy"],
] as const)(
  "finalizing a queued declaration sent at %s leaves the rule %s with payload %s",
  async (sent_at, status, payload) => {
    // given
    const { root, identity, queue } = await fixture()
    const text = "Check artifacts"
    const id = agreementId(text)
    const repo = new GitMemoryRepo({ dir: identity.paths.repo, agentId: identity.id })
    await repo.init({ seedFiles: buildDefaultSeedFiles() })
    const pi = new MemoryFakeExtensionAPI()
    registerAgreementsCommand(pi, fakeDeps({ identity: identity.id, identityPaths: identity.paths }))
    const run = (args: string) => invoke(pi, "agreements", args, fakeCommandContext())
    await run("add " + text)
    const message = {
      kind: "user" as const,
      text,
      captured_at: "2026-08-10T00:00:00.000Z",
      source_message_id: "m2",
      source_line_id: "m2:user",
      sent_at,
    }
    await queue.enqueue({
      identity: identity.id,
      sessionId: "session-1",
      conversationId: "session-1",
      entries: [message],
    })
    let payloadPath = ""
    const createRunner = (): InProcessRunnerLike => ({
      start: async (spec) => {
        payloadPath = join(spec.sessionDir, "facts-payload.json")
        const record = {
          action: "new",
          applies: "global",
          text,
          date: "2026-08-10",
          source: { sessionId: "session-1", messageId: "m2" },
        }
        await writeFile(join(spec.sessionDir, "agreements.jsonl"), JSON.stringify(record) + "\n")
        await run("retire " + id)
        expect(agreementItemsOf(await repo.show("HEAD", AGREEMENTS_PATH))[0]?.status).toBe("retired")
        return handle(spec)
      },
    })
    // when
    const runner = new FactsExtractorRunner(
      runnerOptions(root, identity, queue, "empty", {
        createRunner,
        withWriterLock: async (operation, attempt) => {
          if (payload !== "present") await unlink(payloadPath)
          if (payload === "malformed") await writeFile(payloadPath, "{")
          if (payload === "legacy") await writeFile(payloadPath, "{}")
          return withFactsWriterLock(identity.paths.locks, operation, attempt)
        },
      }),
    )
    const result = await runner.launchPending()
    // then
    expect(result.status).toBe("committed")
    expect(agreementItemsOf(await repo.show("HEAD", AGREEMENTS_PATH))).toMatchObject([{ id, by: "human", status }])
  },
)
