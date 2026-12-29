/// <reference path="../../../bun-test.d.ts" />

import { mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { describe, expect, onTestFinished, test } from "bun:test"

import { getBoulderFilePath } from "./storage/path"
import { createBoulderState, writeBoulderState } from "./storage/write-state"

function createTempDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "boulder-write-state-"))
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }))
  return directory
}

/** A disk that fills up part-way through the next write: half the bytes land, then ENOSPC. */
const fullDisk = {
  writeFileSync: (path: string, data: string, encoding: "utf-8") => {
    writeFileSync(path, data.slice(0, Math.floor(data.length / 2)), encoding)
    throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" })
  },
  renameSync,
  rmSync,
}

describe("writeBoulderState on a full disk", () => {
  test("#given a saved boulder #when a rewrite runs out of space part-way #then the previous file is byte-identical and the error reaches the caller", () => {
    const directory = createTempDirectory()
    const first = createBoulderState(join(directory, "plan-a.md"), "session-a")
    expect(writeBoulderState(directory, first)).toEqual({ ok: true })
    const filePath = getBoulderFilePath(directory)
    const before = readFileSync(filePath, "utf-8")

    const result = writeBoulderState(directory, createBoulderState(join(directory, "plan-b.md"), "session-b"), {
      fileSystem: fullDisk,
    })

    expect(readFileSync(filePath, "utf-8")).toBe(before)
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error.name).toBe("BoulderStateWriteError")
    expect(result.error).toMatchObject({ code: "ENOSPC", path: filePath })
    expect(result.error.message).toContain("Free disk space")
    expect(readdirSync(dirname(filePath)).filter((name) => name.endsWith(".tmp"))).toEqual([])
  })
})
