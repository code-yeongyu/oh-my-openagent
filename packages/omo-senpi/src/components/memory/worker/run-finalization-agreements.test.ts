import { afterEach, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { readFile, readdir, rename, unlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import {
  AGREEMENTS_LOG_PATH as log,
  AGREEMENTS_PATH as picture,
  changeLedger,
  decideCommand,
  renderMemoryFile,
} from "@oh-my-opencode/memory-core"
import { renderReflectionCompletionEntry } from "./completion-renderers"
import { finalizeRecordedOutcome } from "./run-finalization"
import { cleanupFinalizationFixtures, recordedRun } from "./run-finalization.test-support"
import { parseReservationRunLedger } from "./reservation-run-ledger"

afterEach(cleanupFinalizationFixtures)

const note = (text: string) => renderMemoryFile({ description: "Review" }, text + "\n")
const learned = "system/review.md"
const rule = "Check the deployment window before releasing."
const duplicate = "Take a backup before any schema changes."
const files = [log, picture] as const
const base = {
  [log]: '{"op":"future","unknown":1}\r\nopaque line\r\n',
  [picture]: note(rule + "\n" + duplicate + "\n[[system/base]]"),
}
const latest = { [log]: base[log] + '{"op":"future","unknown":2}\r\n', [picture]: note("Use the new window.") }

async function fixture(kind: "dream" | "reflection", moved: boolean) {
  const item = await recordedRun({
    kind,
    seedFiles: { ...base, "system/rollout.md": note(duplicate) },
  })
  const { identity, store, repo, worktree, runDir } = item
  const path = join(runDir, "ledger.json")
  const ledger = { ...item.ledger, systemTokenBudget: 2000, systemTokenTarget: 1000 }
  await writeFile(path, JSON.stringify(ledger))
  const git = async (cwd: string, ...argv: string[]) => {
    const result = await worktree.exec.run(argv, { cwd, timeoutMs: 30_000 })
    if (result.code !== 0) throw new Error(result.stderr)
    return result.stdoutBytes ?? Buffer.from(result.stdout)
  }
  const child = (name: string) => join(worktree.dir, name)
  const finish = async () => {
    if (moved) {
      for (const name of files) await writeFile(join(repo.dir, name), latest[name])
      await repo.commitWrite(files, "/agreements update", { agentId: identity.id, authorName: "Person" })
    }
    const before = await repo.head()
    const ctx = { identity, reservation: store, now: () => Date.parse("2026-12-31T10:00:00Z") }
    const result = await finalizeRecordedOutcome(ctx, runDir, ledger)
    const saved = parseReservationRunLedger(JSON.parse(await readFile(path, "utf8")))
    for (const name of files) {
      const bytes = Buffer.from((moved ? latest : base)[name])
      expect(await git(repo.dir, "show", before + ":" + name)).toEqual(bytes)
      expect(await git(repo.dir, "show", "HEAD:" + name)).toEqual(bytes)
      expect(await readFile(join(repo.dir, name))).toEqual(bytes)
    }
    expect((await git(repo.dir, "log", "--format=%H", before + "..HEAD", "--", ...files)).length).toBe(0)
    const folder = join(repo.dir, ".git", "omo-kept")
    if (existsSync(folder)) {
      const copies = await readdir(folder, { recursive: true })
      for (const name of files) expect(copies.some((copy) => copy.endsWith(name))).toBe(false)
    }
    expect(await repo.status()).toBe("")
    return { result, paths: saved.validatedChangedPaths, before }
  }
  const checkpoint = async (tip: string) =>
    writeFile(
      path,
      JSON.stringify({
        ...ledger,
        finalizePhase: "validated",
        validatedTipSha: tip,
        validatedChangedPaths: [log, learned],
      }),
    )
  return { child, checkpoint, git: (...args: string[]) => git(worktree.dir, ...args), finish, repo }
}

for (const kind of ["dream", "reflection"] as const) {
  for (const moved of [false, true]) {
    const scenario = `#given a ${kind} and a ${moved ? "newer" : "stable"} parent ledger`
    for (const change of [
      "edit",
      "delete",
      "rename",
      "staged rename",
      "stage",
      "index only",
      "commit",
      "undo commit",
    ] as const) {
      test(`${scenario} #when the child attempts a ledger ${change} #then only its note lands`, async () => {
        const { child, git, finish, repo } = await fixture(kind, moved)
        for (const name of files) {
          if (change === "delete") await unlink(child(name))
          else if (change.endsWith("rename")) await rename(child(name), child(name + ".moved"))
          else await writeFile(child(name), name === picture ? "invalid header\n" : "replacement\n")
        }
        if (change !== "edit" && change !== "delete" && change !== "rename") await git("add", "-A")
        if (change === "index only") for (const name of files) await writeFile(child(name), base[name])
        if (change.endsWith("commit")) await git("commit", "-qm", "Child changed the rules")
        if (change === "undo commit") await git("revert", "--no-edit", "HEAD")
        await writeFile(child(learned), note(rule))

        const { result, paths } = await finish()
        expect(result?.outcome).toBe("merged")
        expect(result?.detail).toContain("/agreements")
        expect(result?.completion?.filesChanged).toBe(1)
        const theme = { fg: (_: string, s: string) => s, bg: (_: string, s: string) => s }
        const notice = renderReflectionCompletionEntry(
          { data: result?.completion } as never,
          { expanded: false },
          theme as never,
        )
        expect(notice?.render(160).join("\n")).toContain("/agreements")
        expect(JSON.stringify(result?.completion)).not.toContain(log)
        expect(paths).toEqual([learned])
        expect(await readFile(join(repo.dir, learned), "utf8")).toBe(note(rule))
        for (const name of files) expect(await Bun.file(join(repo.dir, name + ".moved")).exists()).toBe(false)
      })
    }

    for (const name of files) {
      test(`${scenario} #when only ${name} changes #then there is no merge`, async () => {
        const { child, finish, repo } = await fixture(kind, moved)
        await writeFile(child(name), "")
        const { result, paths, before } = await finish()
        expect(result?.outcome).toBe("no_changes")
        expect(result?.detail).toContain("/agreements")
        expect(paths).toEqual([])
        expect(await repo.head()).toBe(before)
      })
    }
  }
  test(`#given a ${kind} #when only the parent updates the rules #then the note still lands without a refusal`, async () => {
    const { child, finish } = await fixture(kind, true)
    await writeFile(child(learned), note(rule))
    const { result, paths } = await finish()
    expect(result?.outcome).toBe("merged")
    expect(result?.completion?.droppedCount).toBeUndefined()
    expect(paths).toEqual([learned])
  })

  test(`#given a ${kind} validated before the guard #when resumed #then the old tip cannot publish the log`, async () => {
    const { child, checkpoint, git, finish } = await fixture(kind, true)
    await writeFile(child(log), "unauthorized\n")
    await writeFile(child(learned), note(rule))
    await git("add", "-A")
    await git("commit", "-qm", "Old checkpoint")
    await checkpoint((await git("rev-parse", "HEAD")).toString().trim())
    const { result, paths } = await finish()
    expect(result?.outcome).toBe("merged")
    expect(result?.detail).toContain("/agreements")
    expect(paths).toEqual([learned])
  })

  test(`#given a ${kind} #when a note linked from the picture moves #then the picture is left alone`, async () => {
    const { child, finish } = await fixture(kind, false)
    await rename(child("system/base.md"), child(learned))
    const { result, paths } = await finish()
    expect(result?.outcome).toBe("merged")
    expect(paths).toEqual([learned])
    expect(result?.completion?.droppedPaths).toEqual(["system/base.md"])
  })
}

test("#given a dream removing a note #when only the picture repeats its line #then the note survives", async () => {
  const { child, finish, repo } = await fixture("dream", false)
  await unlink(child("system/rollout.md"))
  const { result } = await finish()
  expect(result?.outcome).toBe("no_changes")
  expect(result?.completion?.droppedPaths).toEqual(["system/rollout.md"])
  expect(await readFile(join(repo.dir, "system/rollout.md"), "utf8")).toBe(note(duplicate))
})

test("#given a reflection moving a note #when the parent adds a rule linking to it #then its target survives", async () => {
  const old = "reference/old.md"
  const original = note("Run the preflight checklist.")
  const { identity, repo, worktree, store, runDir, ledger } = await recordedRun({
    kind: "reflection",
    seedFiles: { [old]: original, [picture]: note("") },
  })
  await rename(join(worktree.dir, old), join(worktree.dir, "reference/new.md"))
  await writeFile(join(worktree.dir, picture), note("Other rules"))
  const author = { agentId: identity.id, authorName: "Owner" }
  await changeLedger(repo, author, (ops) =>
    decideCommand(ops, { op: "add", scope: "global", text: "Check [[reference/old.md]]" }, 1),
  )
  const before = await repo.head()
  const ctx = { identity, reservation: store, now: () => Date.parse("2026-12-31T10:00:00Z") }
  const result = await finalizeRecordedOutcome(ctx, runDir, ledger)
  expect(result?.outcome).toBe("merge_conflict")
  expect(await repo.head()).toBe(before)
  expect(await repo.show("HEAD", old)).toBe(original)
})

test("#given a reflection editing the ledger #when a correction loses a line #then a separate new note lands", async () => {
  const old = "reference/meeting.md"
  const original = note("Meet at nono")
  const added = note("Bring a spare cable.")
  const { identity, repo, worktree, store, runDir, ledger } = await recordedRun({
    kind: "reflection",
    seedFiles: { [old]: original, [picture]: note(rule) },
  })
  await writeFile(join(worktree.dir, old), note("Meet at noon"))
  await writeFile(join(worktree.dir, picture), note("Other rules"))
  await writeFile(join(worktree.dir, learned), added)
  const ctx = { identity, reservation: store, now: () => Date.parse("2026-12-31T10:00:00Z") }
  const result = await finalizeRecordedOutcome(ctx, runDir, ledger)
  expect(result?.outcome).toBe("merged")
  expect(await repo.show("HEAD", old)).toBe(original)
  expect(await repo.show("HEAD", learned)).toBe(added)
  expect(await repo.show("HEAD", picture)).toBe(note(rule))
})
