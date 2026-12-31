import { describe, expect, test } from "bun:test"
import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"

import {
  AGREEMENTS_PATH,
  AGREEMENTS_LOG_PATH,
  line,
  type Op,
  MemoryBlockCache,
  agreementId,
  parseAgreementsLedger,
  parseMemoryFile,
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
  return parseAgreementsLedger(parseMemoryFile(await repo.show(head, AGREEMENTS_PATH)).body).items.find(
    (item) => item.id === ID,
  )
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
  })
})

test("an eviction and a proposal reach both the person and the model once while only live rules enter the prefix", async () => {
  // given
  const { repo, context } = await fixture()
  const other = "Check package boundaries"
  const reason = "The workspace was split"
  const id = "abcdef1234"
  const ops: Op[] = [
    { op: "seen", id: ID, t: 0, text: TEXT, scope: "global", by: "agent", n: 0 },
    { op: "evict", id: ID, t: 1, keys: [] },
    { op: "add", id, t: 1, text: other, scope: "project" },
    { op: "propose", id, t: 2, key: "message", reason },
  ]
  await writeFile(join(repo.dir, AGREEMENTS_LOG_PATH), ops.map(line).join("\n") + "\n")
  await repo.commitWrite([AGREEMENTS_LOG_PATH], "import", { authorName: "Fixture", agentId: "fixture" })
  const entries: unknown[] = []
  const inputs = createMemoryNoticeInputs({
    resolveContext: () => context,
    loadSettings: () => memorySettings(),
    appendEntry: (_kind, data) => entries.push(data),
  })
  const pi = new FakeExtensionAPI()
  pi.on(
    "before_agent_start",
    createMemoryPromptHandler({
      resolveContext: () => context,
      createRepo: () => repo,
      cache: new MemoryBlockCache(),
      ...inputs,
    }),
  )
  const turn = (n: number) => dispatchEvent(pi, beforeAgentStart("base"), eventContext(SESSION, liveBranch(n)))
  // when
  const first = await turn(1)
  const second = await turn(2)
  // then
  expect(first?.systemPrompt).toContain(other)
  expect(first?.systemPrompt).not.toContain(TEXT)
  expect(entries).toHaveLength(2)
  for (const part of [TEXT, ID, other, reason]) {
    expect(JSON.stringify(entries)).toContain(part)
    expect(first?.message?.content).toContain(part)
    expect(second?.message?.content ?? "").not.toContain(part)
  }
})

test("a pinned prompt follows individual rule ends while other files stay pinned", async () => {
  // given
  const { repo, context } = await fixture()
  const midnight = Date.parse("2028-03-01")
  let now = midnight - 1
  const path = "system/check.md"
  const other = "Review local notes"
  const op: Op = { op: "add", id: ID, t: 1, text: TEXT + " [until 2028-02-29]", scope: "global" }
  await writeFile(join(repo.dir, AGREEMENTS_LOG_PATH), line(op) + "\n")
  await writeFile(join(repo.dir, path), "---\ndescription: Notes\nexpires: 2028-03-01\n---\n" + other + "\n")
  await repo.commitWrite([path, AGREEMENTS_LOG_PATH], "rules", { authorName: "Fixture", agentId: "fixture" })
  const pi = new FakeExtensionAPI()
  pi.on(
    "before_agent_start",
    createMemoryPromptHandler({
      resolveContext: () => context,
      createRepo: () => repo,
      cache: new MemoryBlockCache(),
      pins: createProjectionPins({ now: () => now }),
    }),
  )
  const turn = (n: number) => dispatchEvent(pi, beforeAgentStart("base"), eventContext(SESSION, liveBranch(n)))
  // when
  const before = await turn(1)
  now = midnight
  const after = await turn(2)
  // then
  expect(before?.systemPrompt).toContain(TEXT)
  expect(after?.systemPrompt).not.toContain(TEXT)
  expect(after?.systemPrompt).toContain(other)
  expect(after?.message?.content).toContain(path)
  expect(after?.message?.content).not.toContain(AGREEMENTS_LOG_PATH)
})

test("3b the Senpi prompt warns on an unreadable log and retries the pinned turn", async () => {
  // given
  const { repo, context } = await fixture()
  await writeFile(
    join(repo.dir, AGREEMENTS_LOG_PATH),
    line({ op: "add", id: ID, t: 1, scope: "global", text: TEXT }) + "\n",
  )
  await repo.commitWrite([AGREEMENTS_LOG_PATH], "import", { authorName: "Fixture", agentId: "fixture" })
  const pi = new FakeExtensionAPI()
  pi.on(
    "before_agent_start",
    createMemoryPromptHandler({ resolveContext: () => context, createRepo: () => repo, cache: new MemoryBlockCache() }),
  )
  const turn = (n: number) => dispatchEvent(pi, beforeAgentStart("base"), eventContext(SESSION, liveBranch(n)))
  const read = repo.pathState.readBlobBytes.bind(repo.pathState)
  repo.pathState.readBlobBytes = async () => {
    throw Error("unavailable")
  }
  // when
  const first = await turn(1)
  repo.pathState.readBlobBytes = read
  const second = await turn(2)
  // then
  expect(first?.systemPrompt).toContain("Working agreements could not be read this turn.")
  expect(second?.systemPrompt).toContain(TEXT)
  expect(second?.systemPrompt).not.toContain("Working agreements could not be read this turn.")
})
