import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterAll, expect, test } from "vitest"

import { openSession, spawnEngine } from "../src/index.ts"

// A stand-in engine process: answers the handshake, and splits each reply across two writes so the transport
// must reassemble lines from chunks.
const STUB = `#!/usr/bin/env node
let buffer = ""
process.stdin.setEncoding("utf8")
process.stdin.on("data", (chunk) => {
  buffer += chunk
  for (let at = buffer.indexOf("\\n"); at >= 0; at = buffer.indexOf("\\n")) {
    const { id, method } = JSON.parse(buffer.slice(0, at))
    buffer = buffer.slice(at + 1)
    const result = method === "engine.hello" ? { abi: "omo-computer/1" } : method === "windows" ? [{ id: process.argv[2] }] : {}
    const line = JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n"
    process.stdout.write(line.slice(0, 7))
    setTimeout(() => process.stdout.write(line.slice(7)), 5)
  }
})
`

const dir = mkdtempSync(join(tmpdir(), "omo-computer-sdk-"))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

test("spawnEngine starts the binary on --stdio and carries replies split across chunks", async () => {
  const path = join(dir, "engine")
  writeFileSync(path, STUB)
  chmodSync(path, 0o755)

  const session = await openSession({ transport: spawnEngine(path) })
  const result = await session.call("windows", {}, { callId: "c" })
  session.close()

  expect(result.value).toEqual([{ id: "--stdio" }])
})
