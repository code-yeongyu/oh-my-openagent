import { expect, jest, spyOn, test } from "bun:test"
import { existsSync, symlinkSync, utimesSync } from "node:fs"
import { join } from "node:path"
import * as fs from "@oh-my-opencode/memory-core/fs"
import { retainedFixture } from "./retained-recovery.test-support"

test("#given a backlog #when sessions retire at the first notice #then unreceipted folders go first, newest first, and every copy is reached", async () => {
  const f = await retainedFixture()
  const names = Array.from({ length: 65 }, (_, i) => "save-" + String(i).padStart(3, "0"))
  for (const [index, id] of names.entries()) {
    f.save(id)
    utimesSync(join(f.kept, id), index + 1, index + 1)
  }
  const remaining = () => names.filter((id) => !existsSync(join(f.kept, id, "notified.json")))
  for (let i = 0; i < names.length; i++) {
    const before = remaining()
    const first = before.at(-1)
    if (first === undefined) break
    // Each visit can read just the newest outstanding saves before the UI closes.
    const blocked = new Set(before.slice(0, -16).map((id) => join(f.kept, id, "attempt", "work.md")))
    const gate = Promise.withResolvers<void>()
    const read = fs.readFile
    const spy = spyOn(fs, "readFile").mockImplementation((async (path: string, ...args: []) => {
      if (blocked.has(path)) await gate.promise
      return read(path, ...args)
    }) as typeof read)
    try {
      await f.start("interactive", (_, close) => {
        close()
        gate.resolve()
      })
    } finally {
      gate.resolve()
      spy.mockRestore()
    }
    expect(f.notices.at(-1)).toContain(first)
    expect(remaining().length).toBeLessThan(before.length)
  }
  expect(remaining()).toEqual([])
  expect(f.notices.length).toBeGreaterThan(1)
  const count = f.notices.length
  f.save("fresh")
  await f.start()
  expect(f.notices).toHaveLength(count + 1)
  expect(f.notices.at(-1)).toContain("fresh")
})

test.each([5, 65])(
  "#given %i saves #when all reads finish before the first flush #then show three locations and count the rest",
  async (count) => {
    const f = await retainedFixture()
    const names = Array.from({ length: count }, (_, i) => "run-" + String(i).padStart(3, "0"))
    for (const id of names) f.save(id)
    const { notifyRetainedCopies } = await import("./retained-notice")
    jest.useFakeTimers()
    try {
      await notifyRetainedCopies(
        f.repo,
        {
          notify(message) {
            f.notices.push(message)
          },
        },
        () => true,
      )
    } finally {
      jest.useRealTimers()
    }
    expect(f.notices).toHaveLength(1)
    const message = f.notices.join(" ")
    expect(message).toContain(f.kept)
    expect(names.filter((id) => message.includes(id))).toHaveLength(3)
    expect(message).toContain("and " + (count - 3) + " more")
  },
)

test("#given many identical copies #when a late write reaches one #then show that copy alone", async () => {
  const f = await retainedFixture()
  for (let i = 0; i < 64; i++) f.save("same-" + i, "New text")
  await f.start()
  expect(f.notices).toEqual([])
  f.save("same-63", "Saved through an open descriptor")
  await f.start()
  expect(f.notices).toHaveLength(1)
  expect(f.notices[0]).toContain("same-63")
})

test("#given a delayed read error in A #when B is ready #then the UI can show B before A returns", async () => {
  const f = await retainedFixture()
  const a = f.save("alpha")
  f.save("beta")
  const read = fs.readFile
  const gate = Promise.withResolvers<void>()
  const spy = spyOn(fs, "readFile").mockImplementation((async (path: string, ...args: []) => {
    if (path === a) {
      await gate.promise
      throw Object.assign(new Error("Unreadable"), { code: "EACCES", path })
    }
    return read(path, ...args)
  }) as typeof read)
  try {
    await f.start("interactive", (text) => {
      if (text.includes("beta")) gate.resolve()
    })
  } finally {
    gate.resolve()
    spy.mockRestore()
  }
  expect(f.notices[0]).toContain("beta")
  expect(f.notices.at(-1)).toContain("alpha")
  expect(f.notices.at(-1)).toContain("EACCES")
})

test("#given a copy whose parent is gone #when its saved file is unreadable #then name the folder and continue", async () => {
  const f = await retainedFixture()
  const bad = f.save("alpha", "Earlier save", "missing-parent")
  f.save("beta")
  const read = fs.readFile
  const spy = spyOn(fs, "readFile").mockImplementation((async (p: string, ...args: []) => {
    if (p === bad) throw Object.assign(new Error("Denied"), { code: "EACCES", path: p })
    return read(p, ...args)
  }) as typeof read)
  try {
    await f.start()
  } finally {
    spy.mockRestore()
  }
  expect(f.notices.join(" ")).toContain("EACCES")
  expect(f.notices.join(" ")).toContain("alpha")
  expect(f.notices.join(" ")).toContain("beta")
})

test("#given old and new saves #when binding #then no kept folder is read on the startup path", async () => {
  const f = await retainedFixture()
  f.save("old")
  await f.start()
  f.save("new")
  let bound = false
  const early: string[] = []
  const list = fs.readdir
  const spy = spyOn(fs, "readdir").mockImplementation((async (path: string, ...args: []) => {
    if (!bound && String(path).startsWith(f.kept)) early.push(path)
    return list(path, ...args)
  }) as typeof list)
  try {
    await f.start("interactive", undefined, () => {
      bound = true
    })
  } finally {
    spy.mockRestore()
  }
  expect(early).toEqual([])
  expect(f.notices.at(-1)).toContain("new")
})

test.each(["copy", "link"])(
  "#given one stalled receipt lookup #when a %s is ready #then show it before the lookup returns",
  async (other) => {
    const f = await retainedFixture()
    f.save("alpha")
    if (other === "copy") f.save("beta")
    else symlinkSync(f.repo, join(f.kept, "beta"), process.platform === "win32" ? "junction" : "dir")
    const stat = fs.lstat
    const gate = Promise.withResolvers<void>()
    const spy = spyOn(fs, "lstat").mockImplementation((async (path: string, ...args: []) => {
      if (path === join(f.kept, "alpha", "notified.json")) await gate.promise
      return stat(path, ...args)
    }) as typeof stat)
    try {
      await f.start("interactive", (text) => {
        if (text.includes("beta")) gate.resolve()
      })
    } finally {
      gate.resolve()
      spy.mockRestore()
    }
    expect(f.notices[0]).toContain("beta")
    expect(f.notices.at(-1)).toContain("alpha")
  },
)
