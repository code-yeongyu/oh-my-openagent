import { expect, spyOn, test } from "bun:test"
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import * as fs from "@oh-my-opencode/memory-core/fs"
import { retainedFixture } from "./retained-recovery.test-support"

function denied(path: string, code = "EACCES") {
  return Object.assign(new Error("Access denied"), { code, path })
}

test.each(["EACCES", "ENOTDIR"])(
  "#given %s listing completions #when starting #then the independent UI still names both saves",
  async (code) => {
    const f = await retainedFixture()
    f.save("alpha")
    f.save("beta")
    const list = fs.readdir
    const spy = spyOn(fs, "readdir").mockImplementation((async (path: string, ...args: []) => {
      if (path === f.completionsDir) throw denied(path, code)
      return list(path, ...args)
    }) as typeof list)
    try {
      await f.start()
    } finally {
      spy.mockRestore()
    }
    for (const name of ["alpha", "beta"]) expect(f.notices.join(" ")).toContain(name)
  },
)

test("#given an unreadable kept root #when starting #then report its path and still deliver other completions", async () => {
  const f = await retainedFixture()
  f.save("alpha")
  const list = fs.readdir
  const spy = spyOn(fs, "readdir").mockImplementation((async (path: string, ...args: []) => {
    if (path === f.kept) throw denied(path)
    return list(path, ...args)
  }) as typeof list)
  try {
    await f.start()
  } finally {
    spy.mockRestore()
  }
  expect(f.notices.join(" ")).toContain(f.kept)
  expect(f.entries).toContainEqual(expect.objectContaining({ runId: f.record.runId }))
})

test("#given Git and reflection metadata are both read-only #when showing a saved copy #then every UI sees the path even when writes fail", async () => {
  const f = await retainedFixture()
  f.save("saved")
  const blocked = [f.common, f.context.identityPaths.reflection, join(f.kept, "saved")]
  const open = fs.open
  const spy = spyOn(fs, "open").mockImplementation(async (path, flags, mode) => {
    if (flags !== "r" && blocked.some((dir) => String(path).startsWith(dir))) throw denied(String(path), "EROFS")
    return open(path, flags, mode)
  })
  try {
    for (const path of blocked) chmodSync(path, 0o500)
    for (let i = 0; i < 3; i++) await f.start()
  } finally {
    spy.mockRestore()
    for (const path of blocked) chmodSync(path, 0o700)
  }
  expect(f.notices).toHaveLength(3)
  for (const text of f.notices) expect(text).toContain(join(f.kept, "saved"))
})

for (const fault of ["missing", "damaged", "read-only", "unreadable", "foreign"]) {
  test.each(["receipt", "run", "attempt", "copy"])(
    "#given " + fault + " storage for %s #when checking two runs #then all surviving distinct copies are reported",
    async (target) => {
      const f = await retainedFixture()
      const folder = join(f.kept, "alpha")
      const receipt = join(folder, "notified.json")
      const copy = f.save("alpha", "old text", "removed-dir")
      f.queue("alpha")
      await f.start()
      const old = readFileSync(receipt)
      f.notices.length = 0
      f.save("beta")
      writeFileSync(copy, "new text")
      const path = { run: folder, receipt, copy, attempt: join(folder, "attempt") }[target]
      if (!path) throw Error("Missing test path")
      const directory = target === "run" || target === "attempt"
      if (fault === "missing") rmSync(path, { recursive: true })
      if (fault === "damaged") {
        if (directory) {
          rmSync(path, { recursive: true })
          mkdirSync(path)
          writeFileSync(join(path, "note.md"), "damaged")
        } else writeFileSync(path, "{")
      }
      if (fault === "foreign") {
        if (target === "receipt") writeFileSync(path, old)
        else if (target === "copy") writeFileSync(path, "Different save")
        else {
          rmSync(path, { recursive: true })
          f.save("alpha", "Foreign save")
        }
      }
      const list = fs.readdir
      const read = fs.readFile
      const a = spyOn(fs, "readdir").mockImplementation((async (p: string, ...args: []) => {
        if (fault === "unreadable" && p === path) throw denied(p)
        return list(p, ...args)
      }) as typeof list)
      const b = spyOn(fs, "readFile").mockImplementation((async (p: string, ...args: []) => {
        if (fault === "unreadable" && p === path) throw denied(p)
        return read(p, ...args)
      }) as typeof read)
      try {
        if (fault === "read-only") chmodSync(path, directory ? 0o500 : 0o400)
        await f.start()
        if (fault === "read-only" && (target === "receipt" || target === "run")) await f.start()
      } finally {
        a.mockRestore()
        b.mockRestore()
        if (fault === "read-only" && existsSync(path)) chmodSync(path, directory ? 0o700 : 0o600)
      }
      expect(f.notices.filter((text) => text.includes("beta"))).toHaveLength(1)
      if (fault !== "missing" || target === "receipt") {
        const repeated = fault === "read-only" && (target === "receipt" || target === "run")
        expect(f.notices.filter((text) => text.includes("alpha"))).toHaveLength(repeated ? 2 : 1)
      }
    },
  )
}

test("#given a receipt write fails after display #when the next UI opens #then repeat only that folder until writing succeeds", async () => {
  const f = await retainedFixture()
  f.save("alpha")
  f.save("beta")
  const target = join(f.kept, "alpha", "notified.json")
  const rename = fs.rename
  const spy = spyOn(fs, "rename").mockImplementation(async (from, to, admit) => {
    if (to === target) throw denied(target, "EROFS")
    return rename(from, to, admit)
  })
  try {
    await f.start()
  } finally {
    spy.mockRestore()
  }
  expect(existsSync(target)).toBe(false)
  await f.start()
  await f.start()
  expect(f.notices.filter((t) => t.includes("alpha"))).toHaveLength(2)
  expect(f.notices.filter((t) => t.includes("beta"))).toHaveLength(1)
})
