import { afterEach, expect, test } from "bun:test"
import { once } from "node:events"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { createServer, type Server } from "node:net"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import { runThreadCommand, THREAD_EXIT } from "../bin/lib/thread.js"

// #16510: senpi's host admission refuses the handshake's first frame (get_protocol_info) with the wire code
// `host_unavailable` (senpi-task host-refusal.ts). Through the committed thread SDK bundle that refusal is the public
// `device_unavailable`, exit 3, never an internal_error (exit 5).
const pluginRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "omo-senpi", "plugin")

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})

async function refusingHost(socket: string) {
  const received: string[] = []
  const server: Server = createServer((client) => {
    let buffer = ""
    client.on("data", (chunk) => {
      buffer += chunk.toString()
      for (let newline = buffer.indexOf("\n"); newline >= 0; newline = buffer.indexOf("\n")) {
        const frame = JSON.parse(buffer.slice(0, newline)) as Record<string, unknown>
        buffer = buffer.slice(newline + 1)
        received.push(String(frame.type))
        const reply = { success: false, error: "host_unavailable", errorCode: "host_unavailable" }
        client.end(`${JSON.stringify({ ...reply, id: frame.id, type: "response", command: frame.type })}\n`)
      }
    })
  })
  const listening = once(server, "listening")
  server.listen(socket)
  await listening
  cleanups.push(() => server.close())
  return received
}

test.skipIf(process.platform === "win32")(
  "#given a local host that refuses get_protocol_info with host_unavailable #when omo thread list runs on the shipped SDK #then it answers device_unavailable and exits 3",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "hr-"))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    const agentDir = join(root, "agent")
    const keyRoot = join(root, "keys")
    mkdirSync(agentDir, { recursive: true })
    mkdirSync(join(keyRoot, "rpc", "keys"), { recursive: true, mode: 0o700 })
    const socket = join(root, "h.sock")
    const received = await refusingHost(socket)
    const stdout: string[] = []
    const stderr: string[] = []
    const exitCode = await runThreadCommand(["list", "--json"], {
      engine: { run: () => ({ exitCode: 0, stdout: "", stderr: "" }) },
      pluginRoot,
      agentDir,
      env: { HOME: root, SENPI_RPC_SOCKET: socket, SENPI_RPC_KEY_ROOT: keyRoot },
      cwd: root,
      stdout: { write: (text: string) => void stdout.push(text) },
      stderr: { write: (text: string) => void stderr.push(text) },
      platform: process.platform,
      importThreadClient: async () => ({}),
      identity: { uid: 501, user: "qa" },
    })
    const answer = JSON.parse(stdout.join(""))
    expect({ exitCode, code: answer.error?.code }).toEqual({
      exitCode: THREAD_EXIT.unavailable,
      code: "device_unavailable",
    })
    expect(received).toContain("get_protocol_info")
  },
)
