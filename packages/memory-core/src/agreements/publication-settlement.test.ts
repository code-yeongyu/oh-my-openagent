import { expect, test } from "bun:test"
import { appendFile, readFile, unlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { decideMessage } from "./decide"
import { author, command, devices, id, interrupt, killWriter } from "./devices.test-support"
import { changeLedger, readLedger } from "./ledger"
import { publish, settleLedger } from "./publication"
import { AGREEMENTS_PATH, AGREEMENTS_LOG_PATH } from "./types"

for (const boundary of ["index", AGREEMENTS_PATH]) {
  test.each(["line", "description", "rule edit", "row deletion", "file deletion"] as const)(
    `#given checkout stopped after ${boundary} #when only the index holds a %s #then recovery preserves it`,
    async (edit) => {
      // given
      const { a, sync } = await devices()
      const stopped = interrupt(a, boundary)
      await command(a, { op: "add", scope: "global", text: "Review" })
      stopped()
      const head = await a.head()
      const file = join(a.dir, AGREEMENTS_PATH)
      const old = await a.show("HEAD", AGREEMENTS_PATH)
      if (edit === "file deletion") await unlink(file)
      else {
        const updated = {
          line: old + "Draft from the review\n",
          description: old.replace("description: Agreements", "description: Draft for review"),
          "rule edit": old.replace("Build", "Personal edit"),
          "row deletion": old.replace(/^.*Build.*\n/m, ""),
        }[edit]
        expect(updated).not.toBe(old)
        await writeFile(file, updated)
      }
      await a.git.run(["add", "--", AGREEMENTS_PATH])
      await a.git.run(["restore", "--source=HEAD", "--worktree", "--", AGREEMENTS_PATH])
      const staged = await a.pathState.capture(AGREEMENTS_PATH)
      // when
      if (edit === "rule edit" || edit.endsWith("deletion")) await expect(sync()).rejects.toThrow(/staged.*agreements/i)
      else
        await expect(command(a, { op: "add", scope: "global", text: "Other" })).rejects.toThrow(/staged.*agreements/i)
      // then
      expect(await a.head()).toBe(head)
      expect(await a.pathState.capture(AGREEMENTS_PATH)).toEqual(staged)
    },
  )

  test.each(["settlement", "sync with a comment"])(
    `#given checkout stopped after ${boundary} #when %s runs without settings #then the committed threshold stands`,
    async (mode) => {
      // given
      const { a, sync } = await devices()
      await command(a, { op: "ack", id })
      const stopped = interrupt(a, boundary)
      const source = { sessionId: "review", messageId: "first" }
      await changeLedger(
        a,
        author,
        (ops) =>
          decideMessage(
            ops,
            { op: "breach", id, source, sentAt: Date.parse("2026-12-02") },
            { threshold: 1, limit: 128 },
          ),
        { threshold: 1 },
      )
      stopped()
      const head = await a.head()
      const picture = await a.show("HEAD", AGREEMENTS_PATH)
      expect(picture).toContain("status: needs-human")
      // when
      const log = await a.show("HEAD", AGREEMENTS_LOG_PATH)
      if (mode === "settlement") await settleLedger(a.dir)
      else {
        await appendFile(join(a.dir, AGREEMENTS_PATH), "Keep this comment\n")
        await sync()
      }
      // then
      if (mode === "settlement") {
        expect(await a.head()).toBe(head)
        expect(await readFile(join(a.dir, AGREEMENTS_PATH), "utf8")).toBe(picture)
      } else {
        const saved = await a.show("HEAD", AGREEMENTS_PATH)
        expect(saved).toContain("Keep this comment")
        expect(saved).toContain("status: needs-human")
        expect(await a.show("HEAD", AGREEMENTS_LOG_PATH)).toBe(log)
      }
      expect(await a.status()).toBe("")
    },
  )
}

test("#given committed opaque lines #when checkout stops at HEAD #then recovery recognizes the old index", async () => {
  const { a } = await devices()
  await appendFile(join(a.dir, AGREEMENTS_PATH), "Review draft\n")
  await writeFile(join(a.dir, AGREEMENTS_LOG_PATH), "unknown operation\r\n")
  await a.commitWrite([AGREEMENTS_PATH, AGREEMENTS_LOG_PATH], "Older ledger", author)
  const stopped = interrupt(a, "HEAD")
  await command(a, { op: "add", scope: "global", text: "Review" })
  stopped()
  const head = await a.head()
  await settleLedger(a.dir)
  expect(await a.head()).toBe(head)
  expect(await a.status()).toBe("")
  expect(await a.show("HEAD", AGREEMENTS_PATH)).toContain("Review draft")
  expect(await a.show("HEAD", AGREEMENTS_LOG_PATH)).toContain("unknown operation")
})

test("#given a stopped save #when recovery itself stops before checkout #then sync and later commands can finish", async () => {
  const { a, sync } = await devices()
  await command(a, { op: "add", scope: "global", text: "Review" })
  const stopped = interrupt(a, "HEAD")
  await command(a, { op: "ack", id })
  stopped()
  const file = join(a.dir, AGREEMENTS_PATH)
  for (const comment of ["Bring samples", "Check the date"]) {
    await appendFile(file, comment + "\n")
    const cut = interrupt(a, "HEAD")
    await expect(publish(a, { agentId: "agreements", authorName: "Memory recovery" })).rejects.toThrow("power cut")
    cut()
    expect(await a.show("HEAD", AGREEMENTS_PATH)).toContain(comment)
  }
  const head = await a.head()
  await sync()
  expect(await a.head()).toBe(head)
  expect(await a.status()).toBe("")
  await command(a, { op: "add", scope: "global", text: "Other" })
  const view = await readLedger(a)
  expect(view.rules.get(id)?.n).toBe(0)
  expect(view.picture).toContain("Bring samples")
  expect(view.picture).toContain("Check the date")
  expect(view.rows.map((row) => row.text)).toContain("Other")
})

test("#given an interrupted save #when an earlier unrelated list is staged #then sync preserves the index", async () => {
  const { a, sync } = await devices()
  await command(a, { op: "add", scope: "global", text: "Review" })
  await command(a, { op: "add", scope: "global", text: "Next" })
  const stopped = interrupt(a, "index")
  await command(a, { op: "add", scope: "global", text: "Last" })
  stopped()
  await a.git.run(["restore", "--source=HEAD^^", "--staged", "--", AGREEMENTS_PATH])
  const staged = await a.pathState.capture(AGREEMENTS_PATH)
  await expect(sync()).rejects.toThrow(/staged.*agreements/i)
  expect(await a.pathState.capture(AGREEMENTS_PATH)).toEqual(staged)
})

async function saveList(scenario: string, stop?: string) {
  const { a, sync } = await devices()
  if (scenario === "first save") {
    await a.git.run(["rm", AGREEMENTS_PATH])
    const identity = ["-c", "user.name=Owner", "-c", "user.email=fixture@example.org"]
    await a.git.run([...identity, "commit", "-m", "Start without a list"])
  } else await command(a, { op: "ack", id })
  const stopped = stop && interrupt(a, stop)
  const source = { sessionId: "review", messageId: scenario }
  const message =
    scenario === "first save"
      ? { op: "instruction" as const, text: "Check the date", scope: "global" as const, speaker: "person" as const }
      : { op: "breach" as const, id }
  await changeLedger(a, author, (ops) =>
    decideMessage(ops, { ...message, source, sentAt: Date.parse("2026-12-02") }, { threshold: 3, limit: 128 }),
  )
  if (stopped) stopped()
  else await sync()
  return { a, sync }
}

for (const stop of [undefined, AGREEMENTS_PATH, AGREEMENTS_LOG_PATH]) {
  test.each(["first save", "breach"])(
    `#given a %s after ${stop ?? "completion"} #when the person stages the previous list #then sync holds that exact edit`,
    async (scenario) => {
      const { a, sync } = await saveList(scenario, stop)
      const head = await a.head()
      if (stop !== AGREEMENTS_PATH) expect(await a.status()).toBe("")
      expect(await a.show("HEAD", AGREEMENTS_PATH)).toContain("<!-- agreement-event:")
      if (scenario === "first save") await a.git.run(["rm", "--cached", AGREEMENTS_PATH])
      else await a.git.run(["restore", "--source=HEAD^", "--staged", "--", AGREEMENTS_PATH])
      const staged = await a.pathState.capture(AGREEMENTS_PATH)
      await expect(sync()).rejects.toThrow(/staged.*agreements/i)
      expect(await a.pathState.capture(AGREEMENTS_PATH)).toEqual(staged)
      expect(await a.head()).toBe(head)
    },
  )
}

test("#given a first save stopped after writing the list #when a comment is appended #then sync keeps it and the next rule can land", async () => {
  const { a, sync } = await saveList("first save", AGREEMENTS_PATH)
  const saved = await a.show("HEAD", AGREEMENTS_PATH)
  const file = join(a.dir, AGREEMENTS_PATH)
  expect(await readFile(file, "utf8")).toBe(saved)
  await appendFile(file, "Check the itinerary\n")
  await sync()
  expect(await a.show("HEAD", AGREEMENTS_PATH)).toBe(saved + "Check the itinerary\n")
  await command(a, { op: "add", scope: "global", text: "Bring supplies" })
  expect(await a.show("HEAD", AGREEMENTS_PATH)).toContain("Check the itinerary")
  expect(await a.status()).toBe("")
})

test.each(["first save", "breach"])(
  "#given a %s interrupted after the log index #when recovery stops between comments #then both reach the list",
  async (scenario) => {
    const { a, sync } = await saveList(scenario, "index " + AGREEMENTS_LOG_PATH)
    const saved = await a.show("HEAD", AGREEMENTS_PATH)
    const log = await a.show("HEAD", AGREEMENTS_LOG_PATH)
    const file = join(a.dir, AGREEMENTS_PATH)
    await appendFile(file, "First comment\n")
    await killWriter(a, "HEAD", { save: "recovery" })
    expect(await a.show("HEAD", AGREEMENTS_PATH)).toBe(saved + "First comment\n")
    await appendFile(file, "Second comment\n")
    await sync()
    expect(await a.show("HEAD", AGREEMENTS_PATH)).toBe(saved + "First comment\nSecond comment\n")
    expect(await a.show("HEAD", AGREEMENTS_LOG_PATH)).toBe(log)
    await command(a, { op: "add", scope: "global", text: "Other" })
    expect(await a.status()).toBe("")
  },
)
