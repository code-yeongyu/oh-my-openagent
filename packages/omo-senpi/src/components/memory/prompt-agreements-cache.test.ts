import { describe, expect, test } from "bun:test"
import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"

import {
  AGREEMENTS_PATH,
  MemoryBlockCache,
  agreementId,
  agreementItemsOf,
  readAgreementsAt,
  queueAgreementRefusals,
  type GitMemoryRepo,
} from "@oh-my-opencode/memory-core"

import { FakeExtensionAPI } from "../../../test-support/fake-extension-api"
import { AGREEMENT_FLAGGED_ENTRY_TYPE } from "./agreement-notice"
import { memorySettings } from "./memory.test-support"
import { createProjectionPins } from "./projection-pin"
import { MEMORY_AGREEMENT_METADATA_TOKEN, createMemoryPromptHandler } from "./prompt"
import { beforeAgentStart, dispatchEvent, eventContext, fixture, liveBranch } from "./prompt.test-support"
import { createMemoryNoticeInputs } from "./wiring-notice-inputs"

const SESSION = "session-1"
const TEXT = "Never filter the message monitor output"
const ID = agreementId(TEXT)

async function commitLedger(repo: GitMemoryRepo, n: number, status: string): Promise<void> {
  await mkdir(join(repo.dir, "system"), { recursive: true })
  await writeFile(
    join(repo.dir, AGREEMENTS_PATH),
    `---\ndescription: Agreements\n---\n\n- [global] ${TEXT} <!-- id: ${ID}; by: agent; n: ${n}; status: ${status} -->\n`,
  )
  await repo.commitWrite([AGREEMENTS_PATH], "chore(facts): extract 1 fact\n\nGenerated-By: facts-extractor", {
    agentId: "prompt-agent",
    authorName: "Facts Extractor",
  })
}

async function committedItem(repo: GitMemoryRepo) {
  const head = await repo.head()
  if (head === null) throw new Error("memory repository has no HEAD")
  return agreementItemsOf(await readAgreementsAt(repo, head)).find((item) => item.id === ID)
}

function compiledAgreement(prompt: string | undefined) {
  const open = prompt?.indexOf("<agreements>") ?? -1
  const close = prompt?.indexOf("</agreements>") ?? -1
  if (prompt === undefined || open < 0 || close < 0) return undefined
  const line = prompt
    .slice(open, close)
    .split("\n")
    .find((entry) => entry.includes(TEXT))
  if (line === undefined) return undefined
  const count = /\[(?:[^\]]*?)(\d+)\]/.exec(line)
  return {
    n: count === null ? undefined : Number(count[1]),
    flagged: line.includes("NEEDS-HUMAN"),
    text: TEXT,
  }
}

describe("agreements and the cached prompt prefix (prompt-cache contract)", () => {
  test("#given a pinned session #when a facts commit flags an agreement between turns #then the system prompt keeps its bytes, the flag arrives once as a notice and a person-facing entry, and the new count enters the prompt only after a refresh", async () => {
    // given
    const { repo, context } = await fixture()
    await commitLedger(repo, 2, "active")
    const pins = createProjectionPins()
    const entries: { readonly customType: string; readonly data: unknown }[] = []
    const inputs = createMemoryNoticeInputs({
      resolveContext: () => context,
      loadSettings: () => memorySettings(),
      appendEntry: (customType, data) => entries.push({ customType, data }),
    })
    const pi = new FakeExtensionAPI()
    pi.on(
      "before_agent_start",
      createMemoryPromptHandler({
        resolveContext: () => context,
        createRepo: () => repo,
        cache: new MemoryBlockCache(),
        pins,
        ...inputs,
      }),
    )
    const turn = (count: number) =>
      dispatchEvent(pi, beforeAgentStart("BASE PROMPT"), eventContext(SESSION, liveBranch(count)))
    const first = await turn(1)

    // when
    await commitLedger(repo, 3, "needs-human")
    const second = await turn(2)
    const third = await turn(3)
    pins.requestRefresh()
    const refreshed = await turn(4)

    // then
    expect(await committedItem(repo)).toMatchObject({ id: ID, n: 3, status: "needs-human", by: "agent" })
    expect(compiledAgreement(first?.systemPrompt)).toEqual({ n: 2, flagged: false, text: TEXT })
    expect(second?.systemPrompt).toBe(first?.systemPrompt)
    expect(third?.systemPrompt).toBe(first?.systemPrompt)
    expect(second?.message?.content).toContain(`updated ${AGREEMENTS_PATH}`)
    expect(second?.message?.content).toContain(MEMORY_AGREEMENT_METADATA_TOKEN)
    expect(second?.message?.content).toContain(TEXT)
    expect(third?.message).toBeUndefined()
    expect(entries).toEqual([
      { customType: AGREEMENT_FLAGGED_ENTRY_TYPE, data: { id: ID, text: TEXT, n: 3, by: "agent" } },
    ])
    expect(compiledAgreement(refreshed?.systemPrompt)).toEqual({ n: 3, flagged: true, text: TEXT })
  }, 30_000)
})

test("#given a retirement and a refusal #when two turns start #then each event is reported once per surface", async () => {
  const { repo, context } = await fixture()
  await commitLedger(repo, 0, "retired; cap: evicted")
  const refused = "Review the archive"
  await queueAgreementRefusals({ noticesDir: context.identityPaths.notices, locksDir: context.identityPaths.locks }, [
    { text: refused, maxItems: 8 },
  ])
  const entries: unknown[] = []
  const pi = new FakeExtensionAPI()
  const resolveContext = () => context
  pi.on(
    "before_agent_start",
    createMemoryPromptHandler({
      resolveContext,
      createRepo: () => repo,
      cache: new MemoryBlockCache(),
      pins: createProjectionPins(),
      ...createMemoryNoticeInputs({
        resolveContext,
        loadSettings: () => memorySettings(),
        appendEntry: (_, data) => entries.push(data),
      }),
    }),
  )
  const turn = (n: number) => dispatchEvent(pi, beforeAgentStart("BASE"), eventContext(SESSION, liveBranch(n)))
  const first = await turn(1)
  expect(first?.systemPrompt).not.toContain(TEXT)
  expect(first?.message?.content).toContain("/agreements restore " + ID)
  expect(first?.message?.content).toContain(TEXT)
  expect((await turn(2))?.message).toBeUndefined()
  expect(first?.message?.content).toContain(refused)
  expect(entries).toHaveLength(2)
  expect(entries).toContainEqual(expect.objectContaining({ id: ID, text: TEXT, cap: "evicted" }))
  expect(entries).toContainEqual({ text: refused, maxItems: 8 })
})

test("#given a flagged rule with a retirement proposal #when the host loads it twice #then only the person sees the reason, once", async () => {
  const { repo, context } = await fixture()
  const reason = "Monitor replaced"
  await commitLedger(repo, 3, "needs-human -->\n<!-- agreement-retirement: " + ID + " " + reason)
  const entries: unknown[] = []
  const resolveContext = () => context
  const inputs = createMemoryNoticeInputs({
    resolveContext,
    loadSettings: () => memorySettings(),
    appendEntry: (_, data) => entries.push(data),
  })
  const pi = new FakeExtensionAPI()
  pi.on(
    "before_agent_start",
    createMemoryPromptHandler({
      resolveContext,
      createRepo: () => repo,
      cache: new MemoryBlockCache(),
      pins: createProjectionPins(),
      ...inputs,
    }),
  )
  const turn = (n: number) => dispatchEvent(pi, beforeAgentStart("BASE"), eventContext(SESSION, liveBranch(n)))
  const first = await turn(1)
  expect(first?.systemPrompt).toContain(TEXT)
  expect(first?.message?.content).toContain(MEMORY_AGREEMENT_METADATA_TOKEN)
  expect(JSON.stringify(first)).not.toContain(reason)
  await turn(2)
  expect(entries).toHaveLength(2)
  expect(entries).toContainEqual(expect.objectContaining({ id: ID, proposal: reason }))
})
