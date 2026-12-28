import { describe, expect, onTestFinished, test } from "bun:test"
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { drive, largeCellNotice } from "./omo-native-eval-smoke-run.mjs"

// A stand-in engine that settles first and writes the large cell's completion notification afterwards, the order the
// real engine can take on a slow runner (#16975). It quits as soon as its stdin ends, so a driver that ends stdin on
// the first settle loses the notification.
const LATE_NOTICE_ENGINE = `#!/usr/bin/env node
const { appendFileSync, writeFileSync } = require("node:fs")
const { join } = require("node:path")
const sessionDir = process.argv[process.argv.indexOf("--session-dir") + 1]
const spill = join(sessionDir, "spill.txt")
process.stdin.on("end", () => process.exit(0))
process.stdin.once("data", () => {
  process.stdout.write(JSON.stringify({ type: "agent_start" }) + "\\n")
  process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n")
  setTimeout(() => {
    writeFileSync(spill, "x".repeat(2048))
    const notice = "[eval cell eval-smoke-5 completed. Full output: " + spill + "]"
    appendFileSync(join(sessionDir, "s.jsonl"), JSON.stringify({ type: "custom", text: notice }) + "\\n")
    process.stdout.write(JSON.stringify({ type: "agent_start" }) + "\\n")
    process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n")
  }, 300)
})
`

function lateNoticeSandbox() {
  const root = mkdtempSync(join(tmpdir(), "eval-smoke-run-"))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  const sandbox = {
    root,
    home: join(root, "home"),
    cwd: join(root, "work"),
    agentDir: join(root, "agent"),
    sessionDir: join(root, "sessions"),
    providerPath: join(root, "provider.mjs"),
    binary: join(root, "engine"),
  }
  for (const dir of [sandbox.home, sandbox.cwd, sandbox.agentDir, sandbox.sessionDir]) mkdirSync(dir)
  writeFileSync(sandbox.binary, LATE_NOTICE_ENGINE)
  chmodSync(sandbox.binary, 0o755)
  return sandbox
}

describe("packaged eval smoke drive", () => {
  test.skipIf(process.platform === "win32")(
    "#given an engine that settles before the large cell's notice is written #when driven #then stdin stays open until the notice lands",
    async () => {
      const sandbox = lateNoticeSandbox()
      const result = await drive(sandbox, AbortSignal.timeout(30_000))
      expect(result.code).toBe(0)
      expect(largeCellNotice(sandbox.sessionDir)).toBe(join(sandbox.sessionDir, "spill.txt"))
    },
  )
})
