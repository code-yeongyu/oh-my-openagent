import { describe, expect, spyOn, test } from "bun:test"
import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"

import { AGREEMENTS_PATH, AGREEMENTS_LOG_PATH, agreementId, line, type Op } from "@oh-my-opencode/memory-core"

import * as durability from "../../../../memory-core/src/journal/fsync"
import { memorySettings } from "./memory.test-support"
import { fixture } from "./prompt.test-support"
import { createMemoryNoticeInputs } from "./wiring-notice-inputs"

const TEXT = "Never filter the message monitor output"
const ID = agreementId(TEXT)

describe("memory notice inputs warn sink", () => {
  test("#given a directory-sync EIO after the watermark rename #when each notice is resolved #then the warning reaches onWarn", async () => {
    // given
    const { repo, context } = await fixture()
    await mkdir(join(repo.dir, "system"), { recursive: true })
    await writeFile(
      join(repo.dir, AGREEMENTS_PATH),
      `---\ndescription: Agreements\n---\n\n- [global] ${TEXT} <!-- id: ${ID}; by: agent; n: 3; status: needs-human -->\n`,
    )
    await repo.commitWrite([AGREEMENTS_PATH], "chore(facts): extract 1 fact", {
      agentId: "prompt-agent",
      authorName: "Facts Extractor",
    })
    const warnings: string[] = []
    const inputs = createMemoryNoticeInputs({
      resolveContext: () => context,
      loadSettings: () => memorySettings(),
      appendEntry: () => {},
      onWarn: (message) => {
        warnings.push(message)
      },
    })
    const sync = durability.syncJournalDirectory
    const intercepted = spyOn(durability, "syncJournalDirectory").mockImplementation(async (dir) => {
      if (dir !== context.identityPaths.notices) return sync(dir)
      throw Object.assign(new Error("injected directory sync failure"), { code: "EIO" })
    })
    try {
      // when
      await inputs.resolveSoulNotice(repo, "session-1", context.identity)
      const flagged = await inputs.resolveAgreementsNotice(repo, "session-1", context.identity)
      // then
      expect(flagged).toEqual([expect.objectContaining({ id: ID })])
      expect(warnings).toHaveLength(2)
      expect(warnings.some((message) => message.includes("soul watermark"))).toBe(true)
      expect(warnings.some((message) => message.includes("agreements watermark"))).toBe(true)
    } finally {
      intercepted.mockRestore()
    }
  })
})

test("a released flag migrates once and a later ack opens another episode even without an intervening read", async () => {
  // given
  const { repo, context } = await fixture()
  const { notices } = context.identityPaths
  await mkdir(notices, { recursive: true })
  const legacy = join(notices, "agreements-flagged.json")
  await writeFile(legacy, JSON.stringify({ version: 1, announced: [ID] }))
  const ops: Op[] = [{ op: "seen", t: 1, id: ID, by: "agent", scope: "global", n: 2, text: TEXT }]
  const commit = async () => {
    await writeFile(join(repo.dir, AGREEMENTS_LOG_PATH), ops.map(line).join("\n") + "\n")
    await repo.commitWrite([AGREEMENTS_LOG_PATH], "import", { authorName: "Fixture", agentId: "fixture" })
  }
  await commit()
  const entries: unknown[] = []
  const resolve = (session: string) =>
    createMemoryNoticeInputs({
      resolveContext: () => context,
      loadSettings: () => memorySettings({ agreements: { enabled: true, max_items: 128, needs_human_threshold: 2 } }),
      appendEntry: (_kind, record) => entries.push(record),
    }).resolveAgreementsNotice(repo, session, context.identity)
  // when
  expect(await resolve("first")).toBeUndefined()
  await writeFile(legacy, JSON.stringify({ version: 1, announced: [] }))
  expect(await resolve("second")).toBeUndefined()
  ops.push(
    { op: "ack", id: ID, t: 2, seen: 2, keys: [] },
    { op: "breach", t: 3, id: ID, key: "a" },
    { op: "breach", t: 4, id: ID, key: "b" },
  )
  await commit()
  await Promise.all([resolve("third"), resolve("fourth")])
  // then
  expect(entries).toEqual([{ id: ID, text: TEXT, by: "agent", n: 2 }])
  expect(await resolve("fifth")).toBeUndefined()
})

test("an interrupted append leaves all same-wording proposals for the next session", async () => {
  // given
  const { repo, context } = await fixture()
  const ops: Op[] = []
  for (const id of [ID, "1111111111"]) {
    ops.push(
      { op: "add", t: 1, id, text: TEXT, scope: "project" },
      { op: "propose", t: 2, id, key: "same", reason: "Check " + id },
    )
  }
  await writeFile(join(repo.dir, AGREEMENTS_LOG_PATH), ops.map(line).join("\n") + "\n")
  await repo.commitWrite([AGREEMENTS_LOG_PATH], "import", { authorName: "Fixture", agentId: "fixture" })
  const resolve = (session: string, appendEntry: () => void) =>
    createMemoryNoticeInputs({
      resolveContext: () => context,
      loadSettings: () => memorySettings(),
      appendEntry,
    }).resolveAgreementsNotice(repo, session, context.identity)
  // when
  await expect(
    resolve("first", () => {
      throw new Error("interrupted")
    }),
  ).rejects.toThrow("interrupted")
  const retry = await resolve("second", () => {})
  // then
  expect(retry).toHaveLength(1)
  expect(JSON.stringify(retry)).toContain("Check " + ID)
  expect(JSON.stringify(retry)).toContain("Check 1111111111")
  expect(await resolve("third", () => {})).toBeUndefined()
})

test("3b interruption after the append permits a repeat and cannot lose the flag", async () => {
  // given
  const { repo, context } = await fixture()
  const { deliverNotices } = await import("./agreement-delivery")
  const ops: Op[] = [{ op: "seen", t: 1, id: ID, by: "agent", scope: "global", n: 3, text: TEXT }]
  await writeFile(join(repo.dir, AGREEMENTS_LOG_PATH), ops.map(line).join("\n") + "\n")
  await repo.commitWrite([AGREEMENTS_LOG_PATH], "import", { authorName: "Fixture", agentId: "fixture" })
  const entries: unknown[] = []
  const deliver = () =>
    deliverNotices(repo, {
      noticesDir: context.identityPaths.notices,
      locksDir: context.identityPaths.locks,
      threshold: 3,
      limit: 128,
      append: (record) => {
        entries.push(record)
        if (entries.length === 1) throw Error("interrupted")
      },
    })
  // when
  await expect(deliver()).rejects.toThrow("interrupted")
  await deliver()
  await deliver()
  // then
  expect(entries).toMatchObject([{ id: ID }, { id: ID }])
})

test("a notice ending during the preceding append is neither shown nor consumed", async () => {
  // given
  const { repo, context } = await fixture()
  const { deliverNotices } = await import("./agreement-delivery")
  const end = Date.parse("2028-03-01T00:00Z")
  const ops: Op[] = ["1111111111", "2222222222"].map((id) => ({
    op: "seen",
    id,
    by: "human",
    t: 1,
    scope: "global",
    text: id + " [until 2028-02-29]",
    n: 3,
  }))
  await writeFile(join(repo.dir, AGREEMENTS_LOG_PATH), ops.map(line).join("\n") + "\n")
  await repo.commitWrite([AGREEMENTS_LOG_PATH], "import", { authorName: "Fixture", agentId: "fixture" })
  const clock = spyOn(Date, "now").mockReturnValue(end - 1)
  const deliver = () =>
    deliverNotices(repo, {
      noticesDir: context.identityPaths.notices,
      locksDir: context.identityPaths.locks,
      threshold: 3,
      limit: 128,
      append: () => {
        clock.mockReturnValue(end)
      },
    })
  try {
    // when
    const first = await deliver()
    clock.mockReturnValue(end - 1)
    const second = await deliver()
    // then
    expect(first).toMatchObject([{ id: "1111111111" }])
    expect(second).toMatchObject([{ id: "2222222222" }])
  } finally {
    clock.mockRestore()
  }
})

test.each([true, false])(
  "ambiguous released notice never hides a first flag, earlier target first = %s",
  async (first) => {
    // given
    const { repo, context } = await fixture()
    const { notices } = context.identityPaths
    await mkdir(notices, { recursive: true })
    await writeFile(join(notices, "agreements-flagged.json"), JSON.stringify({ version: 1, announced: ["1c520b6155"] }))
    const docs = {
      op: "seen",
      id: "80c7e09257",
      text: 'Stop [about "docs"]',
      n: 3,
      t: 1,
      by: "human",
      scope: "global",
    } as const
    const other = { ...docs, id: "b18d314699", text: 'Stop [about "docs!"]', n: 2 }
    const ops: Op[] = first ? [docs, other] : [other, docs]
    const commit = async () => {
      await writeFile(join(repo.dir, AGREEMENTS_LOG_PATH), ops.map(line).join("\n") + "\n")
      await repo.commitWrite([AGREEMENTS_LOG_PATH], "import", { authorName: "Fixture", agentId: "fixture" })
    }
    const entries: unknown[] = []
    const resolve = (session: string) =>
      createMemoryNoticeInputs({
        resolveContext: () => context,
        loadSettings: () => memorySettings(),
        appendEntry: (_kind, record) => entries.push(record),
      }).resolveAgreementsNotice(repo, session, context.identity)
    await commit()
    // when
    const initial = await resolve("before")
    ops.push({ op: "breach", id: other.id, t: 2, key: "b" })
    await commit()
    const later = await resolve("after")
    // then
    expect(initial).toEqual([expect.objectContaining({ id: docs.id })])
    expect(later).toEqual([expect.objectContaining({ id: other.id })])
    expect(entries).toHaveLength(2)
    expect(await resolve("again")).toBeUndefined()
  },
)
