import { expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { appendFile, writeFile, unlink, readFile } from "node:fs/promises"
import { join } from "node:path"
import { applyFactsBatch } from "../facts/extraction"
import { GitMemoryRepo } from "../git"
import { decideCommand, decideMessage } from "./decide"
import { author, command, devices, id, initial, interrupt, killWriter, mixed } from "./devices.test-support"
import { gitPath } from "../git/git-dir"
import { line } from "./ops"
import { settleLedger } from "./publication"
import { changeLedger, readLedger } from "./ledger"
import { AGREEMENTS_PATH, AGREEMENTS_LOG_PATH } from "./types"

test.each(["retire", "drop", "breach"] as const)("3.10 %s decides again at the Git boundary", async (op) => {
  // given
  const { a } = await devices()
  const run = a.git.run.bind(a.git)
  let calls = 0
  a.git.run = async (args, ...rest) => {
    if (args.includes("update-ref")) {
      a.git.run = run
      await appendFile(join(a.dir, AGREEMENTS_PATH), "- [project] Build <!-- id: 2222222222; by: human; n: 2 -->\n")
    }
    return run(args, ...rest)
  }
  // when
  if (op === "breach") await applyFactsBatch(a, mixed("Fact"), author)
  else await changeLedger(a, author, (ops) => decideCommand(ops, { op, id }, ++calls))
  // then
  const view = await readLedger(a)
  expect(view.ops.filter((item) => item.op === op)).toHaveLength(2)
  if (op === "breach") expect([...view.rules.values()].map((rule) => rule.n)).toEqual([3, 3])
  else {
    expect(calls).toBe(2)
    expect(view.rows).toHaveLength(0)
  }
  expect((await a.status()).trim()).toBe("")
})

test("S3 a committed stale descendant leaves the original retirement in history", async () => {
  // given
  const { a } = await devices()
  await killWriter(a, "HEAD", { command: { op: "retire", id } })
  const committed = await a.head()
  if (!committed) throw Error("missing HEAD")
  await writeFile(join(a.dir, AGREEMENTS_LOG_PATH), "")
  await writeFile(join(a.dir, AGREEMENTS_PATH), initial)
  await a.commitWrite([AGREEMENTS_LOG_PATH, AGREEMENTS_PATH], "stale descendant", author)
  // when
  const view = await readLedger(a)
  // then
  expect(view.rows).toMatchObject([{ id }])
  expect((await readLedger(a, committed)).retired).toMatchObject([{ id }])
  expect((await a.status()).trim()).toBe("")
})

test("S4 two interruptions before HEAD leave no retirement to replay", async () => {
  // given
  const { a } = await devices()
  await killWriter(a, "before HEAD", { command: { op: "retire", id } })
  await appendFile(join(a.dir, AGREEMENTS_PATH), "- [project] Build <!-- id: 2222222222; by: human; n: 2 -->\n")
  await killWriter(a, "before HEAD", { command: { op: "add", text: "Lost", scope: "global" } })
  await a.git.run(["gc", "--prune=now"])
  // when
  await command(a, { op: "add", text: "Other", scope: "global" })
  // then
  const ledger = await readLedger(a)
  expect(ledger.retired).toEqual([])
  expect(
    ledger.rows
      .find((row) => row.text === "Build")
      ?.ids.slice()
      .sort(),
  ).toEqual([id, "2222222222"])
  expect(ledger.rows.map((row) => row.text)).not.toContain("Lost")
})

test("S4 a failed acknowledgement cannot acknowledge a subsequent breach", async () => {
  // given
  const { a } = await devices(true)
  const lock = gitPath(a.dir, "index.lock")
  await writeFile(lock, "foreign", { flag: "wx" })
  await expect(command(a, { op: "ack", id })).rejects.toThrow("index.lock")
  expect(await readFile(lock, "utf8")).toBe("foreign")
  await unlink(lock)
  // when
  await applyFactsBatch(a, mixed("Next"), author)
  await command(a, { op: "add", text: "Other", scope: "global" })
  // then
  const view = await readLedger(a)
  expect(view.rows.find((r) => r.id === id)).toMatchObject({ n: 3, status: "needs-human" })
  expect(view.ops.some((op) => op.op === "ack")).toBe(false)
})

test("S1 a restore cut after CR is known before retirement", async () => {
  // given
  const { a } = await devices()
  const seen = line({ op: "seen", id, by: "agent", t: 0, text: "Build", scope: "project", n: 2 })
  const restore = line({ op: "restore", id, t: 1900000000000, text: "Build", scope: "project" })
  const raw = seen + "\r\n" + restore + "\r"
  await writeFile(join(a.dir, AGREEMENTS_LOG_PATH), raw)
  await a.commitWrite([AGREEMENTS_LOG_PATH], "cut CRLF", author)
  // when
  await command(a, { op: "retire", id })
  // then
  const view = await readLedger(a)
  expect(view.log?.startsWith(raw + "\n")).toBe(true)
  expect(view.retired).toMatchObject([{ id, by: "human" }])
  expect(view.bad).toEqual([])
})

test.each(["separate", "linked"])("S7 a %s Git directory supports commands and both kinds of facts", async (layout) => {
  // given
  const { a } = await devices(layout === "separate")
  let repo = a
  if (layout === "linked") {
    const dir = join(a.dir, "..", "linked")
    await a.git.run(["worktree", "add", "--detach", dir, "HEAD"])
    repo = new GitMemoryRepo({ dir, agentId: "linked" })
  }
  expect(await readFile(join(repo.dir, ".git"), "utf8")).toStartWith("gitdir:")
  // when
  expect((await applyFactsBatch(repo, mixed("Mixed"), author)).outcome).toBe("committed")
  await command(repo, { op: "retire", id })
  const ordinary = { batchId: randomUUID(), records: mixed("Ordinary").records }
  expect((await applyFactsBatch(repo, ordinary, author)).outcome).toBe("committed")
  // then
  expect((await readLedger(repo)).retired).toMatchObject([{ id, n: 3 }])
  const facts = await repo.show("HEAD", "notes/facts/2026-12.md")
  expect(facts).toContain("Mixed")
  expect(facts).toContain("Ordinary")
  expect((await repo.status()).trim()).toBe("")
})

test("S3 restores a missing receipt but leaves row-only edits for the next write", async () => {
  // given
  const { a, sync } = await devices()
  await command(a, { op: "add", scope: "global", text: "Other" })
  const file = join(a.dir, AGREEMENTS_PATH)
  await applyFactsBatch(a, mixed("Fact"), author)
  const original = await a.show("HEAD", AGREEMENTS_PATH)
  const marker = original.match(/<!-- agreement-event: \w+ -->/)?.[0]
  if (!marker) throw new Error("Missing receipt")
  expect(original).toContain(marker)
  await writeFile(file, original.replace(marker, ""))
  // when
  await sync()
  expect(await readFile(file, "utf8")).toContain(marker)
  const edited = original.replace("Build", "Changed")
  await writeFile(file, edited)
  await sync()
  // then
  expect(await readFile(file, "utf8")).toContain("Changed")
  expect((await readLedger(a)).rows.find((row) => row.id === id)?.text).toBe("Build")
  await command(a, { op: "ack", id })
  expect(await readFile(file, "utf8")).not.toContain("Changed")
})

for (const boundary of ["index", AGREEMENTS_PATH]) {
  test.each(["line", "description", "rule edit"])(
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
      const updated =
        edit === "line"
          ? old + "Draft from the review\n"
          : edit === "rule edit"
            ? old.replace("Build", "Personal edit")
            : old.replace("description: Agreements", "description: Draft for review")
      expect(updated).not.toBe(old)
      await writeFile(file, updated)
      await a.git.run(["add", "--", AGREEMENTS_PATH])
      await a.git.run(["restore", "--source=HEAD", "--worktree", "--", AGREEMENTS_PATH])
      const staged = await a.pathState.capture(AGREEMENTS_PATH)
      // when
      if (edit === "rule edit") await expect(sync()).rejects.toThrow(/staged.*agreements/i)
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
