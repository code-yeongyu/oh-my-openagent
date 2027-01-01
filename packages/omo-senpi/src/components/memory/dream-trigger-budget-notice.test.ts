import * as fs from "@oh-my-opencode/memory-core/fs"
import { expect, spyOn, test } from "bun:test"
import { estimateSystemTokens } from "./commands/tokens"
import { budgetNoticeFixture as setup, note, userTurn } from "./dream-trigger-budget.test-support"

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

test.each(["user", "agent", undefined])(
  "#given a branch attributed to %s #when an opposite follow-up is queued then cancelled #then only the branch counts",
  async (owner) => {
    // given
    const { pi, input, settle } = await setup()
    await input(owner)
    // when
    await input(owner === "user" ? "agent" : "user", "cancelled", true)
    await settle()
    // then
    expect(pi.entries).toHaveLength(owner === "user" ? 1 : 0)
  },
)

test("#given a parseable noncanonical time #when checking pressure #then the record is dropped", async () => {
  // given
  const { f } = await setup()
  const [miss] = await f.misses()
  await fs.writeFile(f.history, JSON.stringify([{ ...miss, at: "2026-03-15T12:00:00Z" }]))
  // when
  const result = await f.pressure()
  // then
  expect(result.status).toBe("active")
  expect(await f.misses()).toEqual([])
})

test.each(["<hc from=sender>", "<hc>", "[Scheduled prompt task]", "  \n<hc>"])(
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

test.each(["before", "during"])(
  "#given a successful end #when the leaf changes %s settlement #then the notice waits for a matching turn",
  async (when) => {
    // given
    const { f, pi, input, branch, ctx } = await setup()
    await input("user")
    await pi.dispatch("agent_end", {}, ctx)
    // when
    if (when === "before") branch.pop()
    const pending = pi.dispatch("agent_settled", {}, ctx)
    if (when === "during") branch.push({ type: "custom", customType: "hint" })
    await pending
    // then
    expect(pi.entries).toHaveLength(0)
    expect((await f.misses())[0]?.shown).toBeUndefined()
    await input("user")
    await pi.dispatch("agent_end", {}, ctx)
    branch.push({ type: "custom", customType: "hint" })
    await pi.dispatch("agent_settled", {}, ctx)
    expect(pi.entries).toHaveLength(1)
  },
)

test.each(["leaf", "tree", "lock"])(
  "#given a pending notice #when reading the branch races the %s #then delivery respects the snapshot",
  async (race) => {
    // given
    const { f, pi, input, settle, duringBranchRead } = await setup()
    await input("user")
    const snapshot = duringBranchRead(race)
    // when
    await settle()
    // then
    if (race === "lock") expect(snapshot.locked).toBe(false)
    else {
      expect(pi.entries).toHaveLength(0)
      expect((await f.misses())[0]?.shown).toBeUndefined()
      await snapshot.restore()
      await settle()
    }
    expect(pi.entries).toHaveLength(1)
  },
)

test.each([
  ["delivery", { type: "custom_message", customType: "session_control_delivery" }, false],
  ["held", { type: "custom", customType: "held-input" }, false],
  ["recalled note", { type: "custom_message", customType: "omo-memorian:recall" }, true],
  ["unknown custom", { type: "message", message: { role: "custom", customType: "reminder" } }, true],
  ["original marker", userTurn("expanded", "  <hc>relay"), false],
  ["original person", userTurn("<hc>expanded", "text"), true],
  ["image", userTurn([{ type: "image" }]), true],
] as const)("#given a newer %s turn #when settling #then its origin alone decides", async (_, turn, deliver) => {
  // given
  const { pi, input, settle, branch } = await setup()
  await input("user")
  branch.push(turn, { type: "message", message: { role: "toolResult" } }, { type: "custom", customType: "bookkeeping" })
  // when
  await settle()
  // then
  expect(pi.entries).toHaveLength(deliver ? 1 : 0)
})
