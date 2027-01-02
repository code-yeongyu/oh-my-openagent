import { afterEach, expect, spyOn, test } from "bun:test"
import {
  closeSync,
  existsSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
  writeSync,
} from "node:fs"
import { join } from "node:path"
import * as fs from "../fs/resilient"
import { cleanupLinkFixtures } from "./completion-links.test-support"
import { b, lockFixtures, second } from "./worktree-publication-lock.test-support"
import { sameFile } from "./worktree-publication-files"
import { a, saved, saveFixtures } from "./worktree-save.test-support"

afterEach(cleanupLinkFixtures)
const setup = saveFixtures()
const setupLock = lockFixtures()

/** NTFS file numbers: a reused record carries its use count in the top 16 bits. These neighbours differ, but not as a Number. */
function largeFileNumbers() {
  const first = (300n << 48n) + 16_000n
  const known = new Map<bigint, bigint>()
  const numbered = (real: typeof fs.lstat) =>
    (async (path: string, options?: { bigint?: boolean }) => {
      const info = await real(path, options as never)
      const { ino } = (await real(path, { bigint: true })) as { ino: bigint }
      const number = known.get(ino) ?? first + BigInt(known.size)
      known.set(ino, number)
      return Object.assign(info, { ino: options?.bigint ? number : Number(number) })
    }) as never
  const [lstat, stat] = [numbered(fs.lstat), numbered(fs.stat as never)]
  const spies = [spyOn(fs, "lstat").mockImplementation(lstat), spyOn(fs, "stat").mockImplementation(stat)]
  return () => {
    for (const spy of spies) spy.mockRestore()
    const numbers = [...known.values()]
    expect(numbers.length).toBeGreaterThan(1)
    expect(new Set(numbers.slice(0, 8)).size).toBe(Math.min(numbers.length, 8))
    expect(new Set(numbers.slice(0, 8).map(Number)).size).toBe(1)
  }
}

test("#given two file numbers from Windows that are equal as a Number #when they are compared #then they are two files", () => {
  const [first, second] = [105553116267959418n, 105553116267959431n]
  expect(Number(first)).toBe(Number(second))
  expect(sameFile({ dev: 1n, ino: first }, { dev: 1n, ino: second })).toBe(false)
  expect(sameFile({ dev: 1n, ino: first }, { dev: 2n, ino: first })).toBe(false)
  expect(sameFile({ dev: 1n, ino: first }, { dev: 1n, ino: first })).toBe(true)
})

const moving = (root: string, runId: string) => {
  const kept = join(root, ".git/omo-kept", runId)
  return existsSync(kept)
    ? readdirSync(kept, { recursive: true, encoding: "utf8" }).some((path) => /\.moving-2.*a\.md$/.test(path))
    : false
}

test("#given a save stopped while the original is set aside and its successor in place #when an editor writes into the original #then resuming keeps that text", async () => {
  // given
  const { root, run, sync } = await setup()
  const editor = openSync(join(root, a), "r+")
  try {
    const stopped = run({
      afterPublicationWrite() {
        if (moving(root, "run-1") && existsSync(join(root, a))) throw Error("stopped")
      },
    })
    await expect(stopped).rejects.toThrow("stopped")
    // when
    writeSync(editor, "Written by the editor", 0)
    const restore = largeFileNumbers()
    try {
      await sync()
    } finally {
      restore()
    }
    await run()
    // then
    expect(saved(root, "Written by the editor")).toBe(true)
  } finally {
    closeSync(editor)
  }
})

test("#given the original was just put back #when an editor replaces the file before the extra link goes #then the original stays", async () => {
  // given
  const { root, run } = await setup()
  const editor = openSync(join(root, a), "r+")
  try {
    const stopped = run({
      afterPublicationWrite() {
        if (moving(root, "run-1") && !existsSync(join(root, a))) throw Error("stopped")
      },
    })
    await expect(stopped).rejects.toThrow("stopped")
    writeSync(editor, "Written by the editor", 0)
    // when
    let replaced = false
    await run({
      afterPublicationWrite() {
        if (replaced || !moving(root, "run-1") || !existsSync(join(root, a))) return
        replaced = true
        writeFileSync(join(root, "mine.tmp"), "Another program's version")
        renameSync(join(root, "mine.tmp"), join(root, a))
      },
    })
    // then
    expect(replaced).toBe(true)
    expect(saved(root, "Written by the editor")).toBe(true)
    expect(saved(root, "Another program's version")).toBe(true)
  } finally {
    closeSync(editor)
  }
})

/** A killed process throws nothing and tidies nothing: its scratch files stay. */
function killed(run: Promise<unknown>, rm: { mockRestore(): void }) {
  return expect(run)
    .rejects.toThrow("killed")
    .finally(() => rm.mockRestore())
}

test("#given omo was killed while a note with added and removed lines was set aside #when another program replaces the note during recovery #then the original stays", async () => {
  // given
  const { root, run } = await setup("mixed")
  const rm = spyOn(fs, "rm")
  const first = run({
    afterPublicationWrite() {
      if (!moving(root, "run-1") || existsSync(join(root, a))) return
      rm.mockImplementation(async () => {})
      throw Error("killed")
    },
  })
  await killed(first, rm)
  const kept = join(root, ".git/omo-kept/run-1")
  const aside = readdirSync(kept, { recursive: true, encoding: "utf8" }).find((path) => /\.moving-2.*a\.md$/.test(path))
  writeFileSync(join(kept, aside ?? ""), "Written by the editor", { flag: "r+" })
  // when
  let replaced = false
  await run({
    afterPublicationWrite() {
      if (replaced || !moving(root, "run-1") || !existsSync(join(root, a))) return
      replaced = true
      writeFileSync(join(root, "mine.tmp"), "Another program's version")
      renameSync(join(root, "mine.tmp"), join(root, a))
    },
  })
  // then
  expect(replaced).toBe(true)
  expect(saved(root, "Written by the editor")).toBe(true)
  expect(saved(root, "Another program's version")).toBe(true)
})

test("#given omo was killed right after placing a new note #when it was edited and then replaced #then the edited text stays", async () => {
  // given
  const { root, run } = await setup("rename")
  const added = join(root, "reference/z.md")
  const rm = spyOn(fs, "rm")
  const first = run({
    afterPublicationWrite() {
      if (!existsSync(added)) return
      rm.mockImplementation(async () => {})
      throw Error("killed")
    },
  })
  await killed(first, rm)
  // when
  writeFileSync(added, "Written by the editor", { flag: "r+" })
  writeFileSync(join(root, "mine.tmp"), "Another program's version")
  renameSync(join(root, "mine.tmp"), added)
  await run()
  // then
  expect(saved(root, "Written by the editor")).toBe(true)
  expect(readFileSync(added, "utf8")).toBe("Another program's version")
})

test("#given the path of a rescued original holds somebody else's file #when resuming #then the original gets a path of its own", async () => {
  // given
  const { root, run, recover } = await setupLock(false, "move")
  const folder = join(root, "reference/kept")
  let appended = false
  const stopped = run({
    afterPublicationWrite() {
      if (!appended && !existsSync(join(root, b))) {
        writeFileSync(join(root, b), "Mine.\n")
        appended = true
      }
      if (existsSync(folder) && readdirSync(folder).length) throw Error("stopped")
    },
  })
  await expect(stopped).rejects.toThrow("stopped")
  const [copy = ""] = readdirSync(folder)
  writeFileSync(join(root, "mine.tmp"), "Somebody else's file")
  renameSync(join(root, "mine.tmp"), join(folder, copy))
  // when
  const restore = largeFileNumbers()
  try {
    await recover()
  } finally {
    restore()
  }
  // then
  const texts = readdirSync(folder).map((name) => readFileSync(join(folder, name), "utf8"))
  expect(texts.toSorted()).toEqual(["Somebody else's file", second].toSorted())
})
