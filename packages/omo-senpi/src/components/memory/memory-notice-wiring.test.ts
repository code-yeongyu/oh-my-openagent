// The direct memory surface reports every commit through onCommit(context, commit). A commit that
// touches a soul path (system/persona.md, system/identity.md) yields ONE soul-updated entry when
// soul.edit_notice is on and nothing otherwise; the direct surface never emits a write-updated entry
// because its own renderResult already draws that row. The receipt-file consumer that once fanned an
// MCP tool_result out to both notices was retired by the memory tool surface consolidation.
import { afterEach, describe, expect, test } from "bun:test"
import { realpathSync } from "node:fs"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { rmEfaultTolerant } from "./teardown.test-support"

import { buildIdentityPaths } from "@oh-my-opencode/memory-core"

import { estimateSystemTokens } from "./commands/tokens"
import { budgetFixture, note } from "./dream-trigger-budget.test-support"
import { createMemoryBinding } from "./binding"
import { createMemoryIdentityContext, type MemoryIdentityContext } from "./context"
import { createMemoryNoticeWiring, type MemoryNoticeWiringOptions } from "./memory-notice-wiring"
import { MemoryFakeExtensionAPI } from "./memory.test-support"
import { SOUL_UPDATED_ENTRY_TYPE } from "./soul-notice"
import { AGREEMENT_FLAGGED_ENTRY_TYPE } from "./agreement-notice"

const IDENTITY = "memory-notice-agent"
const roots: string[] = []

afterEach(async () => {
  await Promise.all(
    roots
      .splice(0)
      .map((root) => rmEfaultTolerant(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })),
  )
})

async function fixture(): Promise<{ context: MemoryIdentityContext }> {
  const root = realpathSync.native(await mkdtemp(join(tmpdir(), "omo-memory-notice-")))
  roots.push(root)
  return { context: noticeContext(buildIdentityPaths(root, IDENTITY)) }
}

function noticeContext(identityPaths: MemoryIdentityContext["identityPaths"]) {
  return createMemoryIdentityContext({
    identity: IDENTITY,
    identityPaths,
    binding: createMemoryBinding({ identity: IDENTITY, repoPath: identityPaths.repo, boundAt: 1 }),
  })
}

const SOUL_COMMIT = {
  sha: "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678",
  subject: "rewrite my persona",
  affectedPaths: ["system/persona.md"],
}
const FACT_COMMIT = {
  sha: "b2c3d4e5f60718293a4b5c6d7e8f901234567890",
  subject: "record the deploy runbook",
  affectedPaths: ["knowledge/deploy.md"],
}

function wiringFor(
  context: MemoryIdentityContext,
  overrides: Partial<MemoryNoticeWiringOptions> = {},
): ReturnType<typeof createMemoryNoticeWiring> {
  return createMemoryNoticeWiring({
    resolveContext: () => context,
    resolveEditNotice: () => true,
    ...overrides,
  })
}

describe("createMemoryNoticeWiring direct surface", () => {
  test("#given a soul commit #when onCommit fires #then exactly one soul notice is emitted with the commit facts", async () => {
    // given
    const { context } = await fixture()
    const pi = new MemoryFakeExtensionAPI()
    const wiring = wiringFor(context)
    wiring.register(pi)

    // when
    wiring.onCommit(context, SOUL_COMMIT)

    // then
    expect(pi.entries).toEqual([{ customType: SOUL_UPDATED_ENTRY_TYPE, data: SOUL_COMMIT }])
  })

  test("#given a non-soul commit #when onCommit fires #then no entry is appended", async () => {
    // given
    const { context } = await fixture()
    const pi = new MemoryFakeExtensionAPI()
    const wiring = wiringFor(context)
    wiring.register(pi)

    // when
    wiring.onCommit(context, FACT_COMMIT)

    // then
    expect(pi.entries).toHaveLength(0)
  })

  test("#given edit_notice disabled #when a soul commit arrives #then no visible entry is appended", async () => {
    // given
    const { context } = await fixture()
    const pi = new MemoryFakeExtensionAPI()
    const wiring = wiringFor(context, { resolveEditNotice: () => false })
    wiring.register(pi)

    // when
    wiring.onCommit(context, SOUL_COMMIT)

    // then
    expect(pi.entries).toHaveLength(0)
  })

  test("#given the edit_notice resolver #when a soul commit arrives #then it is asked for THIS identity", async () => {
    // given
    const { context } = await fixture()
    const pi = new MemoryFakeExtensionAPI()
    const asked: string[] = []
    const wiring = wiringFor(context, {
      resolveEditNotice: (identity) => {
        asked.push(identity)
        return true
      },
    })
    wiring.register(pi)

    // when
    wiring.onCommit(context, SOUL_COMMIT)

    // then
    expect(asked).toEqual([IDENTITY])
  })

  test("#given a wiring that never registered #when onCommit fires #then it is a no-op instead of throwing", async () => {
    // given
    const { context } = await fixture()
    const wiring = wiringFor(context)

    // when / then
    expect(() => wiring.onCommit(context, SOUL_COMMIT)).not.toThrow()
  })

  test("#given registration #when the component registers #then the soul and agreement-flagged entry renderers are registered", async () => {
    // given
    const { context } = await fixture()
    const pi = new MemoryFakeExtensionAPI()

    // when
    wiringFor(context).register(pi)

    // then
    expect(pi.entryRenderers.map((registration) => registration.customType)).toEqual([
      SOUL_UPDATED_ENTRY_TYPE,
      AGREEMENT_FLAGGED_ENTRY_TYPE,
    ])
  })
})

test("#given nothing can move #when an entry fails and sessions retry #then one non-model notice shows each missed tree", async () => {
  // given
  const f = await budgetFixture()
  const pi = new MemoryFakeExtensionAPI()
  wiringFor(noticeContext(f.paths)).register(pi)
  const ctx = { sessionManager: { getSessionId: () => "session" } }
  const deliver = () => pi.dispatch("input", { source: "interactive", attribution: "user" }, ctx)
  const estimate = await estimateSystemTokens(f.paths.repo)
  await f.check()
  await f.finish()

  // when
  await pi.dispatch("input", { source: "rpc", attribution: "agent" }, ctx)
  expect(pi.entries).toHaveLength(0)
  const append = pi.appendEntry.bind(pi)
  pi.appendEntry = () => {
    throw new Error("entry unavailable")
  }
  await expect(deliver()).rejects.toThrow("entry unavailable")
  pi.appendEntry = append
  await Promise.all([deliver(), deliver()])
  await f.manual()
  await f.finish()
  await deliver()

  // then
  expect(pi.entries).toHaveLength(1)
  const entry = pi.entries[0]
  if (!entry) throw new Error("missing notice")
  const renderer = pi.entryRenderers.find(({ customType }) => customType === entry.customType)?.renderer
  if (typeof renderer !== "function") throw new Error("missing renderer")
  const plain = (_color: string, text: string) => text
  const text = renderer(entry, { expanded: false }, { fg: plain, bg: plain }).render(120).join("\n")
  expect(text).toContain(String(estimate.totalTokens))
  expect(text).toContain("240")
  for (const file of estimate.files.slice(0, 3)) expect(text).toContain(file.path)
  expect(text).not.toContain("system/100.md")
  f.advance(24 * 365)
  expect(await f.check()).toMatchObject({ fired: false })
  expect(f.launches).toHaveLength(1)

  await f.commit("system/100.md", note(500))
  await f.check()
  await f.finish()
  await deliver()
  expect(pi.entries).toHaveLength(2)
  expect(pi.entries[1]?.data).toMatchObject({
    files: [{ path: "system/100.md" }, { path: "system/400.md" }, { path: "system/300.md" }],
  })
  expect(pi.messages).toEqual([])
  expect(pi.userMessages).toEqual([])
})
