import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Writable } from "node:stream"
import type { SpawnOptions, SpawnedProcess } from "../../shared/bun-spawn-shim"
import { runRg, runRgCount } from "./cli"

function createTextStream(text: string): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      if (text.length > 0) {
        controller.enqueue(new TextEncoder().encode(text))
      }
      controller.close()
    },
  })
}

function createSpawnedProcess(exited: Promise<number>, stdout = "", stderr = ""): SpawnedProcess {
  return {
    exitCode: null,
    exited,
    stdout: createTextStream(stdout),
    stderr: createTextStream(stderr),
    stdin: new Writable({
      write(_chunk, _encoding, callback) {
        callback()
      },
    }),
    pid: 3919,
    kill() {},
    ref() {},
    unref() {},
  }
}

describe("runRg", () => {
  it("#given mocked spawn rejection #when grep runs #then returns a structured error result", async () => {
    const spawnMock = mock((_command: string[], _options?: SpawnOptions): SpawnedProcess =>
      createSpawnedProcess(Promise.reject(new Error("spawn rejected"))),
    )

    const result = await runRg(
      { pattern: "needle", paths: ["."], timeout: 1000 },
      { path: "rg", backend: "rg" },
      spawnMock,
    )

    expect(result.matches).toEqual([])
    expect(result.totalMatches).toBe(0)
    expect(result.filesSearched).toBe(0)
    expect(result.truncated).toBe(false)
    expect(result.error).toContain("spawn rejected")
  })
})

describe.skipIf(process.platform === "win32")("#given only the system grep is available", () => {
  const grepCli = { path: "grep", backend: "grep" } as const
  let root: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "omo-grep-fallback-"))
    writeFileSync(join(root, "a.ts"), "function  load() {}\nneedle\n")
    writeFileSync(join(root, "b.tsx"), "needle\nneedle\n")
    writeFileSync(join(root, "c.js"), "needle\n")
    writeFileSync(join(root, "d.ts"), "nothing here\n")
    writeFileSync(join(root, "e.bin"), "\0\nneedle\n")
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  it("#when only file names are requested #then returns each matching text file once", async () => {
    const result = await runRg({ pattern: "needle", paths: [root], outputMode: "files_with_matches" }, grepCli)

    expect(result.error).toBeUndefined()
    expect(result.matches.map((match) => match.file).sort()).toEqual([
      join(root, "a.ts"),
      join(root, "b.tsx"),
      join(root, "c.js"),
    ])
  })

  it("#when the pattern uses + and | #then they work as regex operators", async () => {
    const result = await runRg({ pattern: "function\\s+\\w+|nothing", paths: [root], outputMode: "content" }, grepCli)

    expect(result.error).toBeUndefined()
    expect(result.matches.map((match) => match.text).sort()).toEqual(["function  load() {}", "nothing here"])
  })

  it("#when a glob lists alternatives in braces #then searches every alternative", async () => {
    const result = await runRg({ pattern: "needle", paths: [root], globs: ["*.{ts,tsx}"] }, grepCli)

    expect(result.error).toBeUndefined()
    expect([...new Set(result.matches.map((match) => match.file))].sort()).toEqual([
      join(root, "a.ts"),
      join(root, "b.tsx"),
    ])
  })

  it("#when counting #then leaves out files without a match", async () => {
    const results = await runRgCount({ pattern: "needle", paths: [root], globs: ["*.ts"] }, grepCli)

    expect(results).toEqual([{ file: join(root, "a.ts"), count: 1 }])
  })
})
