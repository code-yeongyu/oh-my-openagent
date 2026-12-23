import { describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { dirname, join, sep } from "node:path"
import { anchorMatches, entryClientMessageIdOf, isRecord, isUserEntry } from "./remote-ops"

// Every outbound request from the engine goes to a dead proxy. Without it the engine ignores a fake base URL and calls
// the real provider endpoint with the fake key (#13272 review), so the run would depend on the network and on a model
// turn. With it, no request leaves the host, and the test never waits for a model turn: it stops at the record that
// says the prompt entry is stored.
const DEAD = "http://127.0.0.1:1"
// Cold startup and persistence have independent budgets inside the original 60 s test limit (#17279).
const STARTUP_MS = 45_000
const PERSIST_MS = 10_000

/**
 * The anchor's transcript contract, proven against the engine that ships (#13272 review): a prompt the engine admits
 * persists as a `message` entry with role `user`, the prompt's text and the prompt's `clientMessageId`, before any
 * provider runs. This drives the pinned engine in RPC mode (the mode a remote session runs in) in an isolated home,
 * stops at the engine's own `entry_appended` record for that user entry, and reads the stored entry back, so the
 * fixtures in remote-ops.test.ts can never drift from production's shape.
 */
describe("the engine's persisted prompt entry", () => {
  test("#given a prompt sent over RPC with a clientMessageId #when the engine stores its user entry #then the entry is a user message the anchor matches by text and by id", async () => {
    const root = mkdtempSync(join(tmpdir(), "remote-anchor-e2e-"))
    const home = join(root, "home")
    const agentDir = join(root, "agent")
    const stamp = Date.now().toString(36)
    const text = `anchor-e2e-${stamp}`
    const clientMessageId = `cm-e2e-${stamp}`
    try {
      mkdirSync(home)
      mkdirSync(agentDir)
      const engine = join(
        dirname(createRequire(import.meta.url).resolve("@code-yeongyu/senpi/package.json")),
        "dist",
        "bundle",
        "cli.js",
      )
      const proc = Bun.spawn(["bun", engine, "--mode", "rpc"], {
        cwd: root,
        stdin: "pipe",
        stdout: "pipe",
        stderr: "ignore",
        env: {
          HOME: home,
          USERPROFILE: home,
          TMPDIR: root,
          TEMP: root,
          TMP: root,
          PI_OFFLINE: "1",
          PI_TELEMETRY: "0",
          PATH: process.env.PATH ?? "",
          PI_CODING_AGENT_DIR: agentDir,
          SENPI_CODING_AGENT_DIR: agentDir,
          OMO_CODING_AGENT_DIR: agentDir,
          ANTHROPIC_API_KEY: "k-e2e-not-a-real-key",
          ANTHROPIC_BASE_URL: DEAD,
          HTTPS_PROXY: DEAD,
          HTTP_PROXY: DEAD,
          https_proxy: DEAD,
          http_proxy: DEAD,
          NO_PROXY: "",
          no_proxy: "",
        },
      })
      let phase = "get_state"
      let timedOut = false
      const expire = () => {
        timedOut = true
        proc.kill("SIGKILL")
      }
      let timer = setTimeout(expire, STARTUP_MS)
      const send = async (command: object) => {
        proc.stdin.write(`${JSON.stringify(command)}\n`)
        await proc.stdin.flush()
      }
      const readStored = async () => {
        let sessionFile: string | undefined
        let entryId: string | undefined
        let admitted = false
        const decoder = new TextDecoder()
        let buffered = ""
        for await (const chunk of proc.stdout) {
          buffered += decoder.decode(chunk, { stream: true })
          const lines = buffered.split("\n")
          buffered = lines.pop() ?? ""
          for (const line of lines) {
            if (!line.trim()) continue
            const event: unknown = JSON.parse(line)
            if (!isRecord(event)) continue
            if (event.type === "response" && event.id === "ready") {
              if (event.command !== "get_state" || event.success !== true) throw new Error("RPC get_state rejected")
              if (!isRecord(event.data) || typeof event.data.sessionFile !== "string")
                throw new Error("RPC get_state returned no session file")
              if (sessionFile) throw new Error("Duplicate RPC get_state reply")
              sessionFile = event.data.sessionFile
              clearTimeout(timer)
              phase = "prompt admission"
              timer = setTimeout(expire, PERSIST_MS)
              await send({ id: "send", type: "prompt", message: text, clientMessageId })
            } else if (event.type === "response" && event.id === "send") {
              if (event.command !== "prompt" || event.success !== true) throw new Error("RPC prompt rejected")
              if (!isRecord(event.data) || event.data.clientMessageId !== clientMessageId)
                throw new Error("RPC admitted a different client message")
              admitted = true
              phase = "user entry_appended"
            } else if (event.type === "entry_appended" && isRecord(event.entry)) {
              const entry = event.entry
              if (entry.type === "message" && isUserEntry(entry) && entryClientMessageIdOf(entry) === clientMessageId) {
                if (typeof entry.id !== "string") throw new Error("Stored RPC user entry has no id")
                entryId = entry.id
              }
            }
          }
          if (admitted && entryId) break
        }
        if (timedOut) throw new Error(`RPC timeout waiting for ${phase}`)
        if (!sessionFile || !admitted || !entryId) throw new Error(`RPC stdout closed before ${phase}`)
        return { sessionFile, entryId }
      }
      let stored: Awaited<ReturnType<typeof readStored>>
      try {
        const [result] = await Promise.all([readStored(), send({ id: "ready", type: "get_state" })])
        stored = result
      } finally {
        clearTimeout(timer)
        proc.kill("SIGKILL")
        await proc.exited
      }

      // The entry must be in this isolated session, not just echoed in the RPC envelope or another transcript.
      const { sessionFile, entryId } = stored
      expect(realpathSync(sessionFile).startsWith(realpathSync(agentDir) + sep)).toBe(true)
      const entry = readFileSync(sessionFile, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line): unknown => JSON.parse(line))
        .filter(isRecord)
        .find((record) => record.type === "message" && record.id === entryId)
      if (!entry) throw new Error("Appended RPC user entry is missing from its transcript")
      expect(isUserEntry(entry)).toBe(true)
      expect(anchorMatches([entry], text)).toEqual([0])
      expect(anchorMatches([entry], "a different text entirely", clientMessageId)).toEqual([0])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }, 60_000)
})
