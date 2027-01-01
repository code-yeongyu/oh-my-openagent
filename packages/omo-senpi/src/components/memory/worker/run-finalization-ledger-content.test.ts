import { afterEach, expect, test } from "bun:test"
import { appendFile, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import {
  AGREEMENTS_LOG_PATH as log,
  AGREEMENTS_PATH as picture,
  compileMemoryBlock,
  consumeSoulNoticeDelta,
  renderMemoryFile,
} from "@oh-my-opencode/memory-core"
import { collectHistory } from "../palace/history-collector"
import { finalizeRecordedOutcome } from "./run-finalization"
import { cleanupFinalizationFixtures, pendingFinalizationFixture } from "./run-finalization.test-support"

afterEach(cleanupFinalizationFixtures)

const row = '{"op":"add","t":1770000000000,"id":"e75739e283","text":"Ask before deploying.","scope":"global"}'
const unknown = '{"op":"future","v":9}'
const boundary = "12345678901234567890"
const short = "1234567890123456789"
const initial = row + "\n  " + unknown + " \r\n" + boundary + "\n" + short + "\n"
const added = '{"op":"new-format","rule":"Sign each release."}'
const source = "system/minutes.md"
const dest = "reference/minutes.md"
const archive = "system/archive.md"
const persona = "system/persona.md"
const note = (text: string) => renderMemoryFile({ description: "Meeting" }, text + "\n")
const minutes = note("Keep a copy of the weekly report. ".repeat(80))
const independent = note("Use concise replies.")

async function fixture(kind: "dream" | "reflection", extra: Record<string, string> = {}) {
  const { identity, store, repo, worktree, runDir, ledger } = await pendingFinalizationFixture({
    kind,
    seedFiles: { [log]: initial, [picture]: note("Rules"), ...extra },
  })
  const child = (path: string) => join(worktree.dir, path)
  const parent = (path: string) => join(repo.dir, path)
  const notice = () =>
    consumeSoulNoticeDelta(repo, { noticesDir: identity.paths.notices, locksDir: identity.paths.locks })
  await notice()
  await writeFile(child(persona), independent)
  const save = async (path: string, text: string) => {
    await writeFile(parent(path), text)
    await repo.commitWrite([path], "Update memory", { agentId: identity.id, authorName: "Owner" })
  }
  const finish = async (late = false) => {
    let pending = late
    return finalizeRecordedOutcome(
      {
        identity,
        reservation: store,
        now: () => Date.parse("2026-12-31T10:00:00Z"),
        withWriterLock: async (operation) => {
          if (pending) {
            pending = false
            await save(log, initial + added + "\n")
          }
          return operation()
        },
      },
      runDir,
      ledger,
    )
  }
  const git = async (cwd: string, ...args: string[]) => {
    const result = await worktree.exec.run(args, { cwd, timeoutMs: 30000 })
    if (result.code) throw Error(result.stderr)
    return result.stdout
  }
  return { child, parent, notice, finish, save, git, repo, worktree, identity, ledger, runDir }
}

for (const kind of ["dream", "reflection"] as const) {
  for (const [name, text, material] of [
    ["blockquote", "> " + row, row],
    ["indentation", "  " + row + "  ", row],
    ["inline", 'Record "' + row + '" verbatim', row],
    ["unknown", unknown, unknown],
    ["threshold", "x" + boundary + "z", boundary],
    ["late", "> " + added, added],
  ] as const) {
    test(`#given a ${kind} #when an archive contains ${name} log material #then keep it out of the prompt and history`, async () => {
      const f = await fixture(kind)
      await writeFile(f.child(archive), note(text))
      const result = await f.finish(name === "late")
      expect(result?.outcome).toBe("merged")
      expect(await readFile(f.parent(persona), "utf8")).toBe(independent)
      expect(await compileMemoryBlock(f.repo, { agentId: f.identity.id })).not.toContain(material)
      const { commits } = await collectHistory(f.repo)
      const diff = commits.map((commit) => commit.diff).join("\n")
      expect(diff).toContain("Use concise replies.")
      expect(diff).not.toContain(material)
      expect(result?.detail).toContain("/agreements")
      expect(await Bun.file(f.parent(archive)).exists()).toBe(false)
    })
  }

  test(`#given a ${kind} #when JSON is rewritten and the matching log line is short #then the note lands unchanged`, async () => {
    const f = await fixture(kind)
    const own = note(row.replaceAll(",", ", ") + "\n" + row.replace("deploying.", "deploying!") + "\n" + short)
    const example = JSON.stringify({ example: "x".repeat(624016) })
    await writeFile(f.child("example.json"), example)
    await writeFile(f.child(archive), own)
    const result = await f.finish()
    expect(result?.outcome).toBe("merged")
    expect(result?.completion?.droppedCount).toBeUndefined()
    expect(await readFile(f.parent(archive), "utf8")).toBe(own)
    expect(await readFile(f.parent("example.json"), "utf8")).toBe(example)
  })

  test(`#given a ${kind} #when quoting a description recreates a log line #then only safe notes land`, async () => {
    const description = "Release: check the deployment window"
    const f = await fixture(kind, { [log]: initial + 'description: "' + description + '"\n' })
    await writeFile(f.child(archive), "---\ndescription: " + description + "\n---\nNotes\n")
    const result = await f.finish()
    expect(result?.outcome).toBe("merged")
    expect(await readFile(f.parent(persona), "utf8")).toBe(independent)
    expect(await Bun.file(f.parent(archive)).exists()).toBe(false)
    expect(result?.detail).toContain("/agreements")
  })

  for (const editPicture of [false, true]) {
    test(`#given a ${kind} ${editPicture ? "editing the picture" : "with intact agreements"} #when link repair recreates a log line #then only safe notes land`, async () => {
      const f = await fixture(kind, { [source]: minutes, [dest]: minutes })
      await unlink(f.child(source))
      await writeFile(f.child(archive), note(row.replace("deploying.", "[deploying.](minutes.md)")))
      if (editPicture) {
        await appendFile(f.child(picture), "edit\n")
        await f.save("system/owner.md", note("Unrelated"))
      }
      const result = await f.finish()
      expect(result?.outcome).toBe("merged")
      expect(await readFile(f.parent(persona), "utf8")).toBe(independent)
      expect(await compileMemoryBlock(f.repo, { agentId: f.identity.id })).not.toContain(row)
      expect((await collectHistory(f.repo)).commits.map((commit) => commit.diff).join("\n")).not.toContain(row)
      expect(await Bun.file(f.parent(archive)).exists()).toBe(false)
      expect(result?.detail).toContain("/agreements")
    })

    test(`#given a ${kind} ${editPicture ? "editing the picture" : "with intact agreements"} #when minutes share a log heading #then the whole note moves`, async () => {
      const heading = "## Action items for next week"
      const content = note(heading + "\n" + "Retain the weekly minutes. ".repeat(127))
      const f = await fixture(kind, { [source]: content, [log]: initial + heading + "\n" })
      await mkdir(f.child("reference"), { recursive: true })
      await rename(f.child(source), f.child(dest))
      if (editPicture) await appendFile(f.child(picture), "edit\n")
      if (kind === "dream")
        await writeFile(
          join(f.runDir, "ledger.json"),
          JSON.stringify({ ...f.ledger, origin: "pressure", systemTokenBudget: 400, systemTokenTarget: 300 }),
        )
      const result = await f.finish()
      expect(result?.outcome).toBe("merged")
      expect(result?.reason).not.toBe("budget_not_met")
      expect(await Bun.file(f.parent(source)).exists()).toBe(false)
      expect(await readFile(f.parent(dest), "utf8")).toBe(content)
      expect(result?.completion?.droppedCount).toBe(editPicture ? 1 : undefined)
    })

    const generated = editPicture ? "Omo-Completion-Dropped" : `chore(${kind}): update memory`
    test(`#given a ${kind} and ${generated} in the log #when the parent advances #then the generated message lands`, async () => {
      const f = await fixture(kind, { [log]: initial + generated + "\n" })
      if (editPicture) await appendFile(f.child(picture), "edit\n")
      await f.save("system/owner.md", note("Unrelated"))
      const result = await f.finish()
      expect(result?.outcome).toBe("merged")
      expect(await readFile(f.parent(persona), "utf8")).toBe(independent)
      expect(result?.completion?.droppedCount).toBe(editPicture ? 1 : undefined)
      expect(await f.git(f.repo.dir, "log", "--format=%B", f.ledger.baseSha + "..HEAD")).toContain(generated)
    })
  }

  for (const move of [false, true]) {
    test(`#given a ${kind} #when a ${move ? "renamed" : "new"} path contains a log line #then keep it out of the prompt and history`, async () => {
      const f = await fixture(kind, { [source]: minutes })
      const material = process.platform === "win32" ? boundary : row
      const path = `system/${material}.md`
      if (move) {
        await rename(f.child(source), f.child(path))
        await f.save("system/owner.md", note("Unrelated"))
      } else await writeFile(f.child(path), note("Ordinary note"))
      const result = await f.finish()
      expect(result?.outcome).toBe("merged")
      expect(await readFile(f.parent(persona), "utf8")).toBe(independent)
      expect(await compileMemoryBlock(f.repo, { agentId: f.identity.id })).not.toContain(material)
      expect(await f.git(f.repo.dir, "log", "--name-only", "-z", f.ledger.baseSha + "..HEAD")).not.toContain(material)
      expect(await readFile(f.parent(source), "utf8")).toBe(minutes)
      expect(result?.detail).toContain("/agreements")
    })
  }

  test(`#given a ${kind} #when the owner already uses a log heading elsewhere #then a new note can use it too`, async () => {
    const heading = "## Action items for next week"
    const f = await fixture(kind, { [log]: initial + heading + "\n" })
    await f.save(source, note(heading))
    await writeFile(f.child(archive), note(heading + " and beyond"))
    const result = await f.finish()
    expect(result?.outcome).toBe("merged")
    expect(result?.completion?.droppedCount).toBeUndefined()
    expect(await readFile(f.parent(archive), "utf8")).toBe(note(heading + " and beyond"))
  })

  for (const duplicate of [false, true]) {
    test(`#given a ${kind} editing a legacy note #when a copied line is ${duplicate ? "duplicated" : "unchanged"} #then keep text already in a note`, async () => {
      const prior = note("> " + row)
      const f = await fixture(kind, { [dest]: prior })
      const extra = duplicate ? "> " + row + "\n" : "Update the filing date.\n"
      await appendFile(f.child(dest), extra)
      const result = await f.finish()
      expect(result?.outcome).toBe("merged")
      expect(await readFile(f.parent(dest), "utf8")).toBe(prior + extra)
      expect(result?.completion?.droppedCount).toBe(undefined)
    })
  }

  for (const scenario of ["rename", "copy", "outside", "committed", "refusal", "late"]) {
    test(`#given a ${kind} message from ${scenario} #when refused #then Git and the soul notice use the default subject`, async () => {
      const f = await fixture(kind)
      const misplaced = f.child("commit-message.txt")
      if (scenario === "rename") await rename(f.child(log), misplaced)
      else if (scenario === "refusal") {
        await appendFile(f.child(picture), "edit\n")
        await writeFile(misplaced, "Edited rules")
      } else if (scenario === "committed") {
        await f.git(f.worktree.dir, "add", "-A")
        await f.git(f.worktree.dir, "commit", "-qm", "Weekly review\n\n> " + row)
      } else if (scenario === "outside" || scenario === "late")
        await writeFile(join(f.runDir, "commit-message.txt"), "See " + (scenario === "late" ? added : row))
      else await writeFile(misplaced, row)
      const result = await f.finish(scenario === "late")
      expect(result?.outcome).toBe("merged")
      const subject = "chore(" + kind + "): update memory"
      expect((await f.notice())?.subject).toBe(subject)
      const history = await f.git(f.repo.dir, "log", "--format=%B", f.ledger.baseSha + "..HEAD")
      expect(history).toContain(subject)
      expect(history).not.toContain(row)
      expect(history).not.toContain(added)
      expect(result?.detail).toContain("/agreements")
    })
  }

  for (const concurrent of [false, true]) {
    test(`#given a ${kind} moving minutes with a ledger refusal #when the source ${concurrent ? "changes" : "stays put"} #then respect the original move`, async () => {
      const f = await fixture(kind, { [source]: minutes })
      await mkdir(f.child("reference"), { recursive: true })
      await rename(f.child(source), f.child(dest))
      await appendFile(f.child(picture), "edit\n")
      if (kind === "dream")
        await writeFile(
          join(f.runDir, "ledger.json"),
          JSON.stringify({ ...f.ledger, origin: "pressure", systemTokenBudget: 400, systemTokenTarget: 300 }),
        )
      if (concurrent) await f.save(source, minutes + "New minutes.\n")
      const result = await f.finish()
      if (concurrent && kind === "dream") {
        expect(result).toMatchObject({ outcome: "no_changes", reason: "stale_dream" })
        expect(await readFile(f.parent(source), "utf8")).toBe(minutes + "New minutes.\n")
        expect(await Bun.file(f.parent(dest)).exists()).toBe(false)
      } else {
        expect(result?.outcome).toBe("merged")
        expect(result?.reason).not.toBe("budget_not_met")
        expect(await readFile(f.parent(dest), "utf8")).toBe(concurrent ? minutes + "New minutes.\n" : minutes)
        expect(await Bun.file(f.parent(source)).exists()).toBe(false)
        expect(result?.detail).toContain("/agreements")
      }
    })
  }
}

test("#given a dream whose archive is refused #when the owner changed that path #then the original proposal is stale", async () => {
  const f = await fixture("dream")
  await writeFile(f.child(archive), note(row))
  await f.save(archive, note("Owner's archive"))
  const result = await f.finish()
  expect(result).toMatchObject({ outcome: "no_changes", reason: "stale_dream" })
  expect(await readFile(f.parent(archive), "utf8")).toBe(note("Owner's archive"))
  expect(await Bun.file(f.parent(persona)).exists()).toBe(false)
})
