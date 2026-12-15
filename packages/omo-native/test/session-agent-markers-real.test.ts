import { afterEach, expect, test } from "bun:test"
import { type ChildProcess, spawn } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createInterface } from "node:readline"

import { resolveSenpi } from "../bin/lib/package-paths.js"

// Security contract (the r3 LEAD's ruling on #15669): the SDK's agent-session gate reads 5.1's markers from the process
// environment, so it is only as good as the marker. A real engine started with none of them in its parent's environment
// still hands both to every child a session spawns: the shell a bash tool runs, and a JavaScript process as an eval
// cell's kernel is.

const MARKERS = ["PI_CODING_AGENT", "AI_AGENT", "CI"] as const
const ANSWER_DEADLINE_MS = 60_000
const roots: string[] = []
const engines: ChildProcess[] = []

afterEach(() => {
  for (const engine of engines.splice(0)) engine.kill()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function startSession(): { readonly bash: (command: string) => Promise<string> } {
  const root = mkdtempSync(join(tmpdir(), "omo-session-markers-"))
  roots.push(root)
  const agentDir = join(root, "agent")
  mkdirSync(agentDir, { recursive: true, mode: 0o700 })
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: root,
    TMPDIR: root,
    OMO_CODING_AGENT_DIR: agentDir,
    SENPI_CODING_AGENT_DIR: agentDir,
    PI_CODING_AGENT_DIR: agentDir,
  }
  for (const marker of MARKERS) delete env[marker]
  const engine = spawn(process.execPath, [resolveSenpi().cliPath, "--mode", "rpc", "--no-session"], {
    cwd: root,
    env,
    stdio: ["pipe", "pipe", "ignore"],
  })
  engines.push(engine)
  const waiting = new Map<string, (output: string) => void>()
  createInterface({ input: engine.stdout }).on("line", (line) => {
    const message: unknown = JSON.parse(line)
    if (typeof message !== "object" || message === null) return
    const id = Reflect.get(message, "id")
    const data: unknown = Reflect.get(message, "data")
    const output = typeof data === "object" && data !== null ? Reflect.get(data, "output") : undefined
    if (typeof id === "string" && typeof output === "string") waiting.get(id)?.(output)
  })
  let next = 0
  return {
    bash: (command) => {
      const id = `bash-${++next}`
      const answered = new Promise<string>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error(`no answer to ${id} within ${ANSWER_DEADLINE_MS} ms`)),
          ANSWER_DEADLINE_MS,
        )
        waiting.set(id, (output) => {
          clearTimeout(timer)
          resolve(output)
        })
      })
      engine.stdin?.write(`${JSON.stringify({ id, type: "bash", command })}\n`)
      return answered
    },
  }
}

// The session commands are POSIX shell; Windows has no session shell this asserts on.
test.skipIf(process.platform === "win32")(
  "#given a real engine whose parent environment has no agent marker #when its session runs a shell and a JavaScript child #then both carry PI_CODING_AGENT and AI_AGENT",
  async () => {
    const session = startSession()
    const shell = await session.bash('printf \'PI_CODING_AGENT=%s\\nAI_AGENT=%s\\n\' "$PI_CODING_AGENT" "$AI_AGENT"')
    expect(shell).toMatch(/^PI_CODING_AGENT=true$/m)
    expect(shell).toMatch(/^AI_AGENT=\S+$/m)
    const kernel = await session.bash(
      `"${process.execPath}" -e 'console.log(JSON.stringify({ pi: process.env.PI_CODING_AGENT, ai: process.env.AI_AGENT }))'`,
    )
    const seen: unknown = JSON.parse(kernel.trim())
    expect(seen).toMatchObject({ pi: "true", ai: expect.stringMatching(/\S/) })
  },
)
