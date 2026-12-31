import * as fs from "@oh-my-opencode/memory-core/fs"
import { expect, spyOn, test } from "bun:test"
import { createMemoryBinding } from "./binding"
import { createMemoryIdentityContext } from "./context"
import { estimateSystemTokens } from "./commands/tokens"
import { budgetFixture, note } from "./dream-trigger-budget.test-support"
import { createMemoryNoticeWiring } from "./memory-notice-wiring"
import { MemoryFakeExtensionAPI } from "./memory.test-support"

async function setup() {
  const f = await budgetFixture()
  const pi = new MemoryFakeExtensionAPI()
  const identity = "agent-test"
  const context = createMemoryIdentityContext({
    identity,
    identityPaths: f.paths,
    binding: createMemoryBinding({ identity, repoPath: f.paths.repo, boundAt: 1 }),
  })
  createMemoryNoticeWiring({ resolveContext: () => context, resolveEditNotice: () => true }).register(pi)
  const ctx = { sessionManager: { getSessionId: () => "session", getEntryCount: () => 2 + pi.entries.length } }
  const input = async (attribution: string, text = "input") => {
    await pi.dispatch("input", { source: "interactive", text, attribution, inputId: "i" }, ctx)
    await pi.dispatch("input_disposition", { inputId: "i", disposition: "started" }, ctx)
  }
  const settle = async (outcome = {}) => {
    await pi.dispatch("agent_end", outcome, ctx)
    await pi.dispatch("agent_settled", {}, ctx)
  }
  await f.check()
  await f.finish()
  return { f, pi, input, settle }
}

test("#given nothing can move #when an entry fails and sessions retry #then one non-model notice shows each missed tree", async () => {
  // given
  const { f, pi, input, settle } = await setup()
  const estimate = await estimateSystemTokens(f.paths.repo)

  // when
  await input("agent")
  await settle()
  expect(pi.entries).toHaveLength(0)
  await input("user")
  expect(pi.entries).toHaveLength(0)
  await settle({ aborted: true })
  await settle({ willRetry: true })
  await settle({ messages: [{ role: "assistant", stopReason: "error" }] })
  expect(pi.entries).toHaveLength(0)
  const append = pi.appendEntry.bind(pi)
  pi.appendEntry = () => {
    throw new Error("entry unavailable")
  }
  await expect(settle()).rejects.toThrow("entry unavailable")
  expect((await f.misses())[0]?.shown).toBeUndefined()
  pi.appendEntry = () => undefined
  await expect(settle()).rejects.toThrow()
  expect((await f.misses())[0]?.shown).toBeUndefined()
  pi.appendEntry = append
  await Promise.all([settle(), settle()])
  await f.manual()
  await f.finish()
  await input("user")
  await settle()

  // then
  expect(pi.entries).toHaveLength(1)
  expect((await f.misses())[0]?.shown).toBe(true)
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
  await input("agent")
  await settle()
  expect(pi.entries).toHaveLength(1)
  await input("user")
  await settle()
  expect(pi.entries).toHaveLength(2)
  expect(pi.entries[1]?.data).toMatchObject({
    files: [{ path: "system/100.md" }, { path: "system/400.md" }, { path: "system/300.md" }],
  })
  expect(pi.messages).toEqual([])
  expect(pi.userMessages).toEqual([])
})

test("#given a superseded tree #when it returns #then its pending notice appears once", async () => {
  // given
  const { f, pi, input, settle } = await setup()
  await f.commit("system/100.md", note(155))
  // when
  await input("user")
  await settle()
  expect(pi.entries).toHaveLength(0)
  expect((await f.misses())[0]?.shown).toBeUndefined()
  await f.commit("system/100.md", note(100))
  await input("user")
  await settle()
  // then
  expect(pi.entries).toHaveLength(1)
  expect((await f.misses())[0]?.shown).toBe(true)
  expect(await f.pressure()).toEqual({ status: "unchanged_system" })
})

test("#given a persisted notice #when rendered before input #then the dream date is visible and paths contain no display controls", async () => {
  // given
  const { pi } = await setup()
  const renderer = pi.entryRenderers.find((r) => r.customType === "omo-memory:dream-budget")?.renderer
  if (typeof renderer !== "function") throw new Error("missing renderer")
  const plain = (_color: string, text: string) => text
  // when
  const files = [{ path: "system/a\u202eb.md", tokens: 300 }]
  const data = { at: "2026-03-15T12:00:00.000Z", totalTokens: 500, targetTokens: 240, files }
  const lines = renderer({ data }, { expanded: false }, { fg: plain, bg: plain }).render(120)
  // then
  expect(lines.join("")).toContain("system/ab.md")
  expect(lines.join("")).toContain("2026-03-15")
})

test.each(["<hc from=sender>", "<hc>", "[Scheduled prompt task]"])(
  "#given a user-attributed %s input #when settling #then it cannot consume the notice",
  async (marker) => {
    // given
    const { pi, input, settle } = await setup()
    // when
    await input("user")
    await settle({ aborted: true })
    await input("user", marker + " message")
    await settle()
    // then
    expect(pi.entries).toHaveLength(0)
    await input("user")
    await settle()
    expect(pi.entries).toHaveLength(1)
  },
)

test("#given a transient read error #when the next turn settles #then the same file supplies the notice", async () => {
  // given
  const { f, pi, input, settle } = await setup()
  await input("user")
  const before = await fs.stat(f.history)
  const failingRead = new Proxy(fs.readFile, {
    apply(target, receiver, args: Parameters<typeof fs.readFile>) {
      const file = args[0]
      if (file === f.history || (typeof file === "object" && "fd" in file))
        throw Object.assign(new Error("read failed"), { code: "EIO" })
      return Reflect.apply(target, receiver, args)
    },
  })
  const read = spyOn(fs, "readFile").mockImplementation(failingRead)
  try {
    // when
    await settle()
    expect(pi.entries).toHaveLength(0)
    expect((await fs.stat(f.history)).ino).toBe(before.ino)
  } finally {
    read.mockRestore()
  }
  // then
  await settle()
  expect(pi.entries).toHaveLength(1)
  expect((await f.misses())[0]?.shown).toBe(true)
})

test("#given a delivered notice #when persisting shown fails #then the process retries the mark without another entry", async () => {
  // given
  const { f, pi, input, settle } = await setup()
  await input("user")
  const rename = fs.rename
  const failure = spyOn(fs, "rename").mockImplementation(async (from, to) => {
    if (to === f.history) throw new Error("write failed")
    await rename(from, to)
  })
  try {
    // when
    await settle()
    expect(pi.entries).toHaveLength(1)
    expect((await f.misses())[0]?.shown).toBeUndefined()
  } finally {
    failure.mockRestore()
  }
  // then
  await input("user")
  await settle()
  expect(pi.entries).toHaveLength(1)
  expect((await f.misses())[0]?.shown).toBe(true)
})
