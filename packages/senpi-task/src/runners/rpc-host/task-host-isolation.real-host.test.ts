import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  type EnsureHostInput,
  loadSenpiBarrel,
  senpiDecideHostAction,
  senpiEngineBuildIdentity,
  senpiProbeHost,
  type TaskDaemonHostPort,
} from "../../lazy/senpi-barrel"
import { type SocketHost, startSocketHost } from "../../manager/__fixtures__/model-chain-engines"
import { DAEMON_LAUNCH_FIXTURE } from "./__fixtures__/daemon-launch"
import { ensureTaskDaemon, HostUnavailableError } from "./daemon"

// #8975 / senpi#8586: a task child on the task host must load only the extensions omo names, as an in-process child
// (`noExtensions`) and a per-child RPC child (`--no-extensions`) do. The ensure asks for a host without discovery,
// and the ENGINE's own decision, over a REAL host's probe answer, refuses a host that discovers.

const BUDGET_MS = 30_000
setDefaultTimeout(BUDGET_MS)

const roots: string[] = []
const hosts: SocketHost[] = []

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.stop()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

async function realHost(discovery: "on" | "off") {
  const root = mkdtempSync(join(tmpdir(), "th-isolation-"))
  roots.push(root)
  const home = join(root, "home")
  const agentDir = join(root, "agent")
  mkdirSync(home, { recursive: true })
  mkdirSync(agentDir, { recursive: true, mode: 0o700 })
  const host = await startSocketHost(
    root,
    {
      PATH: process.env["PATH"] ?? "",
      HOME: home,
      SENPI_CODING_AGENT_DIR: agentDir,
      BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
    },
    discovery,
  )
  hosts.push(host)
  return { agentDir, socket: host.socket, pid: host.pid }
}

/** The engine's probe and decision; the ensure itself only records what omo asked the engine to launch. */
async function enginePort(pid: number) {
  await loadSenpiBarrel()
  const ensured: EnsureHostInput[] = []
  const port: TaskDaemonHostPort = {
    probeHost: senpiProbeHost(),
    decideHostAction: senpiDecideHostAction(),
    engineBuildIdentity: senpiEngineBuildIdentity(),
    ensureHost: async (input) => {
      ensured.push(input)
      return { pid, socket: input.socket, reused: true }
    },
  }
  return { port, ensured }
}

function ensureOn(agentDir: string, socket: string, port: TaskDaemonHostPort) {
  return ensureTaskDaemon({
    agentDir,
    env: DAEMON_LAUNCH_FIXTURE.parentEnv,
    policy: "upgrade",
    socket,
    ports: {
      host: port,
      launchSpec: { path: DAEMON_LAUNCH_FIXTURE.specPath, spec: DAEMON_LAUNCH_FIXTURE.spec },
      bunRuntimeAvailable: true,
    },
  })
}

describe.skipIf(process.platform === "win32")("a task host runs without extension discovery (#8975)", () => {
  test("#given a real host that discovers extensions on the task socket #when omo ensures its task host there #then the engine refuses it and nothing attaches", async () => {
    // given
    const { agentDir, socket, pid } = await realHost("on")
    const { port, ensured } = await enginePort(pid)

    // when
    const failure = await ensureOn(agentDir, socket, port).catch((error: unknown) => error)

    // then
    expect(failure).toBeInstanceOf(HostUnavailableError)
    expect(failure).toMatchObject({ reason: "engine_refused", fallbackAllowed: false })
    expect(ensured).toEqual([])
  })

  test("#given a real host launched without discovery #when omo ensures its task host there #then it is reused and the launch omo asks for runs --no-extensions", async () => {
    // given
    const { agentDir, socket, pid } = await realHost("off")
    const { port, ensured } = await enginePort(pid)

    // when
    const result = await ensureOn(agentDir, socket, port)

    // then
    expect(result.action).toBe("reuse")
    expect(ensured).toHaveLength(1)
    expect(ensured[0]?.hostArgs).toEqual([...DAEMON_LAUNCH_FIXTURE.taskHostArgs])
  })
})
