import * as fs from "@oh-my-opencode/memory-core/fs"
import { onTestFinished, spyOn } from "bun:test"
import { mkdirSync, realpathSync, writeFileSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { recapFixture } from "./reflection-recap.test-support"
import { createRetainedSession } from "./retained-session"

export async function retainedFixture() {
  const root = realpathSync.native(await mkdtemp(join(tmpdir(), "kept-session-")))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const { context, completionsDir, record } = await recapFixture(root, { finishedAt: new Date().toISOString() })
  const repo = context.identityPaths.repo
  const kept = join(repo, ".git", "omo-kept")
  const current = join(repo, "work.md")
  mkdirSync(kept, { recursive: true })
  writeFileSync(current, "New text")
  function save(id: string, text = "Editor save", subdir = "") {
    const folder = join(kept, id, "attempt", subdir)
    mkdirSync(folder, { recursive: true })
    const path = join(folder, "work.md")
    writeFileSync(path, text)
    return path
  }
  const entries: unknown[] = []
  const scans: Promise<unknown>[] = []
  function session(id: string, write?: (entry: unknown, file: string) => void) {
    const file = join(root, id + ".jsonl")
    let leaf: unknown
    const sessionManager = { getLeafEntry: async () => leaf, getSessionFile: () => write && file }
    return {
      identityContext: context,
      sessionId: id,
      trackNoticeScan: (scan: Promise<unknown>) => scans.push(scan),
      retainedSession: createRetainedSession({ sessionManager }, () => true),
      api: {
        registerEntryRenderer() {},
        appendEntry(customType: string, data?: unknown) {
          entries.push(data)
          leaf = { type: "custom", customType, data, id: "entry-" + entries.length }
          write?.(leaf, file)
        },
      },
    }
  }
  return { root, repo, kept, entries, scans, session, save, context, completionsDir, record }
}

export function deny(path: string, write = false) {
  const failure = Object.assign(new Error("Access denied"), { code: write ? "EROFS" : "EACCES", path })
  const open = fs.open
  const read = fs.readFile
  const rename = fs.rename
  const block = (file: unknown) =>
    String(file) === path ||
    String(file).startsWith(path + ".tmp-") ||
    String(file).startsWith(join(path, "notifying.json")) ||
    String(file).startsWith(join(path, "notified.json"))
  const a = spyOn(fs, "open").mockImplementation(async (file, flags, mode) => {
    if (block(file) && (!write || flags !== "r")) throw failure
    return open(file, flags, mode)
  })
  const b = spyOn(fs, "readFile").mockImplementation(((file: string, ...args: []) => {
    if (!write && block(file)) throw failure
    return read(file, ...args)
  }) as typeof read)
  const c = spyOn(fs, "rename").mockImplementation(async (from, to, admit) => {
    if (write && block(to)) throw failure
    return rename(from, to, admit)
  })
  return () => {
    a.mockRestore()
    b.mockRestore()
    c.mockRestore()
  }
}
