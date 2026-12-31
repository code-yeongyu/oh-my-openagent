import { afterEach, describe, expect, it, mock } from "bun:test"
import * as fs from "node:fs"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { readFileTail } from "../src/file-tail.ts"

const temporaryDirectories: string[] = []

function writeTemporaryFile(content: string): string {
  const directory = mkdtempSync(join(tmpdir(), "omo-file-tail-"))
  temporaryDirectories.push(directory)
  const filePath = join(directory, "transcript.jsonl")
  writeFileSync(filePath, content)
  return filePath
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

describe("readFileTail", () => {
  it("#given a file longer than the limit #when read #then returns only its last bytes", () => {
    expect(readFileTail(writeTemporaryFile("old line\nnew line\n"), 9)).toBe("new line\n")
  })

  it("#given a file within the limit #when read #then returns all of it", () => {
    expect(readFileTail(writeTemporaryFile("new line\n"), 512)).toBe("new line\n")
  })

  it("#given an empty file #when read #then returns an empty string", () => {
    expect(readFileTail(writeTemporaryFile(""), 512)).toBe("")
  })

  it("#given a missing file #when read #then throws so the caller can treat it as unreadable", () => {
    expect(() => readFileTail(join(tmpdir(), "omo-file-tail-missing", "transcript.jsonl"), 512)).toThrow("ENOENT")
  })

  it.each([0, -1])("#given a limit of %d bytes #when read #then returns an empty string", (maxBytes) => {
    expect(readFileTail(writeTemporaryFile("new line\n"), maxBytes)).toBe("")
  })

  it("#given a file system that returns fewer bytes than asked #when read #then still reaches the end of the file", () => {
    const original = { ...fs }
    const shortReadSync = (fd: number, buffer: Uint8Array, offset: number, length: number, position: number): number =>
      original.readSync(fd, buffer, offset, Math.min(length, 4), position)
    mock.module("node:fs", () => ({ ...original, readSync: shortReadSync }))
    try {
      expect(readFileTail(writeTemporaryFile("old line\nnew line\n"), 9)).toBe("new line\n")
    } finally {
      mock.module("node:fs", () => original)
    }
  })
})
