import { expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { appendFile, writeFile, unlink, readFile } from "node:fs/promises"
import { join } from "node:path"
import { applyFactsBatch } from "../facts/extraction"
import { GitMemoryRepo } from "../git"
import { decideCommand } from "./decide"
import { author, command, devices, id, initial, killWriter, mixed } from "./devices.test-support"
import { gitPath } from "../git/git-dir"
import { line } from "./ops"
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
