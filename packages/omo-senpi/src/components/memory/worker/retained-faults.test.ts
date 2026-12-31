import { expect, spyOn, test } from "bun:test"
import { appendFileSync, chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import * as fs from "@oh-my-opencode/memory-core/fs"
import { consumePendingReflectionCompletions, renderReflectionCompletionEntry } from "./completion"
import { recoverRetainedNotices } from "./retained-notice"
import { deny, retainedFixture } from "./retained-recovery.test-support"

type Fixture = Awaited<ReturnType<typeof retainedFixture>>
function queue(f: Fixture, id: string) {
  const path = join(f.completionsDir, id + ".json")
  writeFileSync(path, JSON.stringify({ ...f.record, runId: id, retainedFolder: join(f.kept, id) }))
  return path
}
function damage(path: string, fault: string) {
  if (fault === "unreadable") return deny(path)
  if (fault === "read-only") {
    chmodSync(path, 0o400)
    const restore = deny(path, true)
    return () => {
      restore()
      if (existsSync(path)) chmodSync(path, 0o600)
    }
  }
  if (fault === "missing") rmSync(path)
  else writeFileSync(path, fault === "empty" ? "" : readFileSync(path).subarray(0, 4))
  return () => undefined
}
async function start(f: Fixture, id: string) {
  const live = f.session(id, (entry, file) => appendFileSync(file, JSON.stringify(entry) + "\n"))
  try {
    await consumePendingReflectionCompletions(f.completionsDir, f.context.identity, live)
    await Promise.all(f.scans)
  } finally {
    await live.retainedSession.close()
  }
}
const files = [
  "saved copy",
  "notifying.json",
  "notified.json",
  "original session",
  "completion record",
  "old index",
  "notice.lock",
] as const
for (const fault of ["missing", "empty", "truncated", "unreadable", "read-only"]) {
  test.each(files)(
    "#given " + fault + " %s #when two runs are pending #then the other notice arrives exactly once",
    async (file) => {
      const f = await retainedFixture()
      const copy = f.save("a")
      const folder = join(f.kept, "a")
      const index = join(f.kept, "+notified")
      const interrupted = f.session("earlier", (entry, path) => {
        appendFileSync(path, JSON.stringify(entry) + "\n")
        if (file !== "notified.json") throw new Error("Interrupted")
      })
      await recoverRetainedNotices(interrupted, [])
      await interrupted.retainedSession.close()
      expect(f.entries).toHaveLength(1)
      f.entries.length = 0
      const record = queue(f, "a")
      writeFileSync(index, '"a"\n')
      const lock = join(folder, "notice.lock")
      if (file === "notice.lock") writeFileSync(lock, "abandoned")
      const path = {
        "saved copy": copy,
        "notifying.json": join(folder, "notifying.json"),
        "notified.json": join(folder, "notified.json"),
        "original session": join(f.root, "earlier.jsonl"),
        "completion record": record,
        "old index": index,
        "notice.lock": lock,
      }[file]
      const restore = damage(path, fault)
      try {
        f.save("b")
        const other = queue(f, "b")
        for (const id of ["next", "later"]) await start(f, id)
        expect(f.entries.filter((item) => (item as { runId: string }).runId === "b")).toHaveLength(1)
        expect(JSON.parse(readFileSync(other, "utf8")).delivery.status).toBe("consumed")
        const reports = f.entries.filter((item) => (item as { runId: string }).runId === "a")
        expect(reports.length).toBeLessThanOrEqual(1)
        if (
          ["unreadable", "empty", "truncated"].includes(fault) &&
          ["original session", "notifying.json", "notified.json", "saved copy", "completion record"].includes(file)
        ) {
          expect(reports).toHaveLength(1)
          if (fault === "unreadable" || file !== "saved copy")
            expect(JSON.stringify(reports)).toContain(JSON.stringify(path).slice(1, -1))
        }
      } finally {
        restore()
      }
    },
  )
}

test.each(["folder", "notified.json", "notifying.json", "completion"] as const)(
  "#given a read-only %s #when the first delivery cannot be recorded there #then warn once and drain the rest",
  async (file) => {
    const f = await retainedFixture()
    f.save("a")
    f.save("b")
    const path = queue(f, "a")
    queue(f, "b")
    const folder = join(f.kept, "a")
    const target = file === "folder" ? folder : file === "completion" ? path : join(folder, file)
    const restore = deny(target, true)
    const warnings: string[] = []
    try {
      for (const id of ["next", "later"]) {
        const live = f.session(id, (entry, path) => appendFileSync(path, JSON.stringify(entry) + "\n"))
        try {
          await consumePendingReflectionCompletions(f.completionsDir, f.context.identity, {
            ...live,
            ui: {
              notify(message) {
                warnings.push(message)
              },
            },
          })
        } finally {
          await live.retainedSession.close()
        }
      }
      for (const id of ["a", "b"])
        expect(f.entries.filter((item) => (item as { runId: string }).runId === id)).toHaveLength(1)
      expect(
        [...warnings, ...f.entries.map((entry) => JSON.stringify(entry))].filter((text) => text.includes("EROFS")),
      ).toHaveLength(1)
    } finally {
      restore()
    }
  },
)

test("#given a read-only run that becomes writable #when its saved file changes #then confirm each version only once", async () => {
  const f = await retainedFixture()
  const copy = f.save("a")
  const restore = deny(join(f.kept, "a"), true)
  try {
    await start(f, "first")
  } finally {
    restore()
  }
  writeFileSync(copy, "A different save")
  for (const id of ["second", "third"]) await start(f, id)
  expect(f.entries.filter((item) => (item as { runId: string }).runId === "a")).toHaveLength(2)
})

test("#given an inaccessible retained root #when draining #then other completions still arrive and one warning names the root", async () => {
  const f = await retainedFixture()
  const list = fs.readdir
  const spy = spyOn(fs, "readdir").mockImplementation(((path: string, ...args: []) => {
    if (path === f.kept) throw Object.assign(new Error("Access denied"), { code: "EACCES", path })
    return list(path, ...args)
  }) as typeof list)
  const warnings: string[] = []
  try {
    for (const id of ["first", "second"]) {
      await consumePendingReflectionCompletions(f.completionsDir, f.context.identity, {
        ...f.session(id),
        ui: {
          notify(text) {
            warnings.push(text)
          },
        },
      })
    }
  } finally {
    spy.mockRestore()
  }
  expect(f.entries).toHaveLength(1)
  expect(warnings).toHaveLength(1)
  expect(warnings[0]).toContain(f.kept)
  expect(warnings[0]).toContain("EACCES")
})

test("#given no UI callback #when recording proof fails after append #then the session shows the write error once", async () => {
  const f = await retainedFixture()
  f.save("a")
  queue(f, "a")
  const target = join(f.kept, "a", "notified.json")
  const restore = deny(target, true)
  try {
    for (const id of ["first", "second"]) await start(f, id)
  } finally {
    restore()
  }
  const theme = { fg: (_: string, t: string) => t, bg: (_: string, t: string) => t }
  const lines = f.entries.map((data) =>
    renderReflectionCompletionEntry({ data } as never, { expanded: false }, theme as never)
      ?.render(400)
      .join(""),
  )
  expect(lines.filter((text) => text?.includes(target) && text.includes("EROFS"))).toHaveLength(1)
})
