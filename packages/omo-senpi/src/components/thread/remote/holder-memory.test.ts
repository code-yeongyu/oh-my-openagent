import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileHolderMemory, holderMemoryFile } from "./holder-memory"
import type { RemoteSessionRow } from "./ports"

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})
const agentDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "holder-memory-"))
  dirs.push(dir)
  return dir
}

const ROW: RemoteSessionRow = {
  device: "b7c41e09d2a64f1e",
  session_id: "rk-b",
  durable_id: "0bb00001-0000-4000-8000-000000000001",
  title: "beta",
  project: "/work/b",
  path: "/work/b",
  state: "idle",
  updated_ms: 1_700_000_000_000,
  source: "live",
}

describe("#given the holder memory file of an agent dir (#15277)", () => {
  test("#given rows saved by one process #when another loads the same file #then it reads the rows' identity fields back", async () => {
    const file = holderMemoryFile(agentDir())
    fileHolderMemory(file).save([ROW])
    const { source: _, ...kept } = ROW
    expect(await fileHolderMemory(file).load()).toEqual([kept])
  })

  test("#given no file, or a file that is not JSON #when it is loaded #then it loads as nothing and says why for the bad file", async () => {
    const file = holderMemoryFile(agentDir())
    expect(await fileHolderMemory(file).load()).toEqual([])
    fileHolderMemory(file).save([])
    writeFileSync(file, "{not json")
    const lines: string[] = []
    expect(await fileHolderMemory(file, (line) => lines.push(line)).load()).toEqual([])
    expect(lines).toHaveLength(1)
  })
})
