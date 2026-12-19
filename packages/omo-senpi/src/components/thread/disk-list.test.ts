import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

import { listDiskSessions } from "./disk-list"

const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function sessionId(index: number): string {
  return `0195f0c2-1a2b-7c3d-8e4f-${index.toString(16).padStart(12, "0")}`
}

// Encode the same absolute cwd in the session header and directory, including the drive on Windows.
function workspaceDirectory(sessionsDir: string, path: string) {
  const cwd = resolve(path)
  const dir = join(sessionsDir, `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`)
  mkdirSync(dir)
  return { cwd, dir }
}

function writeSession(directory: string, index: number, modifiedSeconds: number, cwd = "/tmp/workspace"): string {
  const created = new Date(Date.UTC(2026, 0, 1) + index * 1000).toISOString()
  const id = sessionId(index)
  const path = join(directory, `${created.replace(/[:.]/g, "-")}_${id}.jsonl`)
  writeFileSync(path, `${JSON.stringify({ type: "session", id, cwd, timestamp: created })}\n`)
  utimesSync(path, modifiedSeconds, modifiedSeconds)
  return id
}

describe("listDiskSessions", () => {
  test("#given more session files than one listing stats #when listed with all_scope #then only the newest files by name are ranked by modification time, and the listing names every file it did not read", () => {
    const sessionsDir = mkdtempSync(join(tmpdir(), "disk-list-"))
    dirs.push(sessionsDir)
    const directory = join(sessionsDir, "--tmp-workspace--")
    mkdirSync(directory)
    const base = 1_800_000_000
    // The oldest file by name was touched last: a listing that stats every file ranks it first.
    const oldest = writeSession(directory, 0, base + 10_000)
    const newest: string[] = []
    for (let index = 1; index <= 1000; index += 1) newest.push(writeSession(directory, index, base + index))

    const listed = listDiskSessions(sessionsDir, { all_scope: true })

    const ids = listed.sessions.map((session) => session.durable_id)
    expect(listed.unread).toHaveLength(801)
    expect(listed.unread).toContain(oldest)
    expect(listed.unread).not.toContain(newest.at(-1))
    expect(ids).toHaveLength(200)
    expect(ids).not.toContain(oldest)
    expect(ids).toEqual(newest.slice(-200).reverse())
  })

  test("#given a few session files #when listed #then every one is read, newest modification first, and none is left unread", () => {
    const sessionsDir = mkdtempSync(join(tmpdir(), "disk-list-"))
    dirs.push(sessionsDir)
    const directory = join(sessionsDir, "--tmp-workspace--")
    mkdirSync(directory)
    const base = 1_800_000_000
    const first = writeSession(directory, 0, base + 30)
    const second = writeSession(directory, 1, base + 10)
    const third = writeSession(directory, 2, base + 20)

    const listed = listDiskSessions(sessionsDir, { all_scope: true })

    expect(listed.unread).toEqual([])
    expect(listed.sessions.map((session) => session.durable_id)).toEqual([first, third, second])
  })

  test("#given session directories for /work and sibling /work-other side by side #when listed for /work #then /work-other is neither read nor counted in unread (#14315)", () => {
    const sessionsDir = mkdtempSync(join(tmpdir(), "disk-list-sibling-"))
    dirs.push(sessionsDir)
    const work = workspaceDirectory(sessionsDir, "/work")
    const sibling = workspaceDirectory(sessionsDir, "/work-other")
    const base = 1_800_000_000

    const workIds: string[] = []
    for (let index = 0; index < 210; index += 1) {
      workIds.push(writeSession(work.dir, index, base + index, work.cwd))
    }
    // Sibling /work-other has 250 newer sessions that would crowd out /work's 200-session cap and inflate unread
    const siblingIds = new Set<string>()
    for (let index = 500; index < 750; index += 1) {
      siblingIds.add(writeSession(sibling.dir, index, base + index, sibling.cwd))
    }

    const listed = listDiskSessions(sessionsDir, { workspaceRoots: [work.cwd] })

    expect(listed.sessions).toHaveLength(200)
    expect(listed.sessions.every((session) => session.cwd === work.cwd)).toBe(true)
    expect(listed.sessions.some((session) => siblingIds.has(session.durable_id))).toBe(false)
    expect(listed.unread).toHaveLength(10)
    expect(listed.unread.some((id) => siblingIds.has(id))).toBe(false)
    expect(listed.sessions.map((session) => session.durable_id)).toEqual(workIds.slice(-200).reverse())
  })

  test("#given /work, child /work/sub, and sibling /work-other #when listed for /work #then child /work/sub is kept while sibling /work-other is excluded (#14315)", () => {
    const sessionsDir = mkdtempSync(join(tmpdir(), "disk-list-child-"))
    dirs.push(sessionsDir)
    const work = workspaceDirectory(sessionsDir, "/work")
    const child = workspaceDirectory(sessionsDir, "/work/sub")
    const sibling = workspaceDirectory(sessionsDir, "/work-other")
    const base = 1_800_000_000

    const rootId = writeSession(work.dir, 1, base + 10, work.cwd)
    const childId = writeSession(child.dir, 2, base + 20, child.cwd)
    // Include a malformed file first in the sibling directory to ensure probing skips non-header files and still checks real headers
    writeFileSync(join(sibling.dir, "0000_corrupt.jsonl"), "not-json\n")
    const siblingId = writeSession(sibling.dir, 3, base + 30, sibling.cwd)

    const listed = listDiskSessions(sessionsDir, { workspaceRoots: [work.cwd] })

    expect(listed.sessions.map((session) => session.durable_id)).toEqual([childId, rootId])
    expect(listed.sessions.map((session) => session.durable_id)).not.toContain(siblingId)
    expect(listed.unread).toEqual([])
  })
})
