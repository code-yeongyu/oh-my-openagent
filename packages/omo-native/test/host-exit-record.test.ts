import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { hostExitLogPath, hostProcessRole } from "../host-exit-record"

const FIXTURE = join(import.meta.dir, "fixtures", "host-exit-fixture.ts")
const READY_TIMEOUT_MS = 15_000
const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

type Record = { readonly event: string; readonly pid: number; readonly [key: string]: unknown }

function agentDir(): string {
  const root = mkdtempSync(join(tmpdir(), "omo-host-exit-"))
  roots.push(root)
  mkdirSync(join(root, "rpc-host-daemon"))
  return root
}

function records(dir: string): Record[] {
  return readFileSync(hostExitLogPath(dir), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Record)
}

async function startFixture(dir: string, mode: string) {
  const child = Bun.spawn([process.execPath, FIXTURE, dir, mode], { stdout: "pipe", stderr: "pipe" })
  const reader = child.stdout.getReader()
  const ready = (async () => {
    let seen = ""
    while (!seen.includes("ready\n")) {
      const chunk = await reader.read()
      if (chunk.done) throw new Error(`fixture ended before ready: ${seen}`)
      seen += new TextDecoder().decode(chunk.value)
    }
  })()
  let timer: ReturnType<typeof setTimeout> | undefined
  await Promise.race([
    ready,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("fixture never became ready")), READY_TIMEOUT_MS)
    }),
  ]).finally(() => clearTimeout(timer))
  return child
}

// Windows has no POSIX signals: kill(signal) ends the process with TerminateProcess, so neither its handler nor its exit
// event runs and it writes no exit line. The next host start accounts for it as vanished, as for SIGKILL (#16156).
const SIGNALS_RUN_HANDLERS = process.platform !== "win32"

async function expectVanished(dir: string, pid: number | undefined) {
  expect(records(dir).filter((record) => record.event === "exit")).toHaveLength(0)
  const next = await startFixture(dir, "exit0")
  await next.exited
  const vanished = records(dir).filter((record) => record.event === "exit" && record.pid === pid)
  expect(vanished).toMatchObject([{ reason: "vanished", role: "supervisor", detectedBy: next.pid }])
}

describe("host exit record", () => {
  for (const [signal, code] of [
    ["SIGTERM", 143],
    ["SIGHUP", 129],
  ] as const) {
    test(`#given a host whose engine handles ${signal} #when it is signalled #then one exit line names the signal, the code and its memory`, async () => {
      const dir = agentDir()
      const child = await startFixture(dir, "engine")
      if (!SIGNALS_RUN_HANDLERS && signal === "SIGHUP") {
        // Windows cannot deliver SIGHUP at all: the host keeps running, and its later end is still accounted for.
        expect(() => child.kill("SIGHUP")).toThrow("ENOSYS")
        expect(child.exitCode).toBeNull()
        child.kill("SIGTERM")
        await child.exited
        return expectVanished(dir, child.pid)
      }
      child.kill(signal)
      expect(await child.exited).toBe(code)
      if (!SIGNALS_RUN_HANDLERS) return expectVanished(dir, child.pid)
      const exits = records(dir).filter((record) => record.event === "exit")
      expect(exits).toHaveLength(1)
      expect(exits[0]).toMatchObject({ pid: child.pid, role: "supervisor", reason: `signal:${signal}`, code })
      expect(exits[0]?.rssBytes).toBeGreaterThan(0)
      expect(exits[0]?.maxRssBytes).toBeGreaterThan(0)
    })
  }

  test("#given a host with no engine handler yet #when SIGTERM arrives #then it still dies of SIGTERM and logs it", async () => {
    const dir = agentDir()
    const child = await startFixture(dir, "bare")
    child.kill("SIGTERM")
    await child.exited
    expect(child.signalCode).toBe("SIGTERM")
    if (!SIGNALS_RUN_HANDLERS) return expectVanished(dir, child.pid)
    expect(records(dir).filter((record) => record.event === "exit")).toMatchObject([
      { pid: child.pid, reason: "signal:SIGTERM" },
    ])
  })

  test("#given a host that throws #when it crashes #then the exit line carries the crash message", async () => {
    const dir = agentDir()
    const child = await startFixture(dir, "crash")
    expect(await child.exited).toBe(1)
    expect(records(dir).filter((record) => record.event === "exit")).toMatchObject([
      { pid: child.pid, reason: "crash: forced host crash", code: 1 },
    ])
  })

  test("#given a host that exits on its own #when it ends #then the line says exit:0", async () => {
    const dir = agentDir()
    const child = await startFixture(dir, "exit0")
    expect(await child.exited).toBe(0)
    expect(records(dir).filter((record) => record.event === "exit")).toMatchObject([
      { pid: child.pid, reason: "exit:0", code: 0 },
    ])
  })

  test("#given a host SIGKILLed before any exit path ran #when the next host starts #then it records the vanished one", async () => {
    const dir = agentDir()
    const killed = await startFixture(dir, "engine")
    killed.kill("SIGKILL")
    await killed.exited
    await expectVanished(dir, killed.pid)
  })
})

describe("hostProcessRole", () => {
  test("#given each launch #then only a supervisor or a socket host child is a host process", () => {
    expect(hostProcessRole(["--internal-rpc-host-supervisor", "--socket", "/s"])).toBe("supervisor")
    expect(hostProcessRole(["--mode", "rpc", "--multi-session", "--listen", "unix:///h.sock"])).toBe("host")
    expect(hostProcessRole(["--mode", "rpc"])).toBeUndefined()
    expect(hostProcessRole(["--", "--internal-rpc-host-supervisor"])).toBeUndefined()
  })
})
