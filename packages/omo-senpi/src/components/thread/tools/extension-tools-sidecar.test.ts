import { expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { useTestTimeout } from "../../../../../../test-support/test-deadline"
import { spawnTimeout } from "../../../../test-support/spawn-timeout"

const packageRoot = fileURLToPath(new URL("../../../..", import.meta.url))

// A fresh runtime: the suite's other imports must not hide an eager load of the thread client sidecar.
const probe = `
import { mock } from "bun:test"
const root = process.env.PROBE_ROOT
let loads = 0
mock.module("#omo-thread-session-runtime", () => {
  loads++
  throw new Error("the thread client sidecar loaded while no extension session tool is declared")
})
const { mkdtempSync } = await import("node:fs")
const { tmpdir } = await import("node:os")
const { join } = await import("node:path")
const { createGatewayStore } = await import(root + "/src/components/thread/gateway/store.ts")
const { buildExtensionTools } = await import(root + "/src/components/thread/tools/extension-tools.ts")
const { UNKNOWN_CALLER } = await import(root + "/src/components/thread/tools/ports.ts")
const agentDir = mkdtempSync(join(process.env.HOME ?? tmpdir(), "et-sidecar-"))
const store = createGatewayStore({ agentDir })
const unused = async () => { throw new Error("not used by this probe") }
const host = {
  socket: "/tmp/et-sidecar.sock",
  listSessions: async () => [],
  openSession: async () => undefined,
  getMessages: async () => [],
  getState: async () => ({ isStreaming: false }),
  prompt: unused,
  interrupt: unused,
  setSessionName: unused,
  setModel: unused,
  getAvailableModels: async () => [],
  setThinkingLevel: unused,
  getAvailableThinkingLevels: async () => [],
}
const tools = await buildExtensionTools({
  host,
  store,
  stateDirectory: mkdtempSync(join(process.env.HOME ?? tmpdir(), "et-sidecar-state-")),
  callerSessionId: () => UNKNOWN_CALLER,
  callerWorkspaceRoot: () => process.cwd(),
})
await store.dispose()
console.log(JSON.stringify({ loads, names: tools.map((tool) => tool.name) }))
`

test("#given a store with no declared session tool #when a session builds its extension session tools #then the thread client sidecar is never loaded", async () => {
  useTestTimeout(45_000)
  const home = mkdtempSync(join(tmpdir(), "omo-extension-tools-sidecar-"))
  let exitCode: number
  let stdout: string
  let stderr: string
  try {
    const child = Bun.spawn([process.execPath, "--eval", probe], {
      cwd: packageRoot,
      env: { PATH: process.env.PATH, HOME: home, TMPDIR: process.env.TMPDIR, PROBE_ROOT: packageRoot },
      stdout: "pipe",
      stderr: "pipe",
      timeout: spawnTimeout(),
    })
    ;[exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
  expect(exitCode, stderr).toBe(0)
  expect(JSON.parse(stdout)).toEqual({ loads: 0, names: [] })
}, 45_000)
