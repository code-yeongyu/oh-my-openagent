import { afterEach, describe, expect, test } from "bun:test"
import { join } from "node:path"

import type { ExtensionAPI, ExtensionError } from "@code-yeongyu/senpi"

import { loadSenpiBarrel } from "../../lazy/senpi-barrel"
import { InProcessRunner } from "../in-process"
import { runFixtureScript, type BoundedRun } from "./__fixtures__/bounded-run"
import {
  acceptsConnections,
  createBuiltinChildMachine,
  loopbackPort,
  openBoundSession,
  watchHttpServers,
  type BuiltinChildMachine,
  type ServerWatch,
} from "./__fixtures__/builtin-child"
import { createRestoredChildHandle, type ChildSession } from "./child-handle"
import { TIMELINE_PREFIX } from "./__fixtures__/bridge-timeline"

// #9413: an in-process child loads senpi's builtin extensions, and codemode closes its per-session
// bridge server only on session_shutdown. A bridge port that still accepts connections after
// teardown is exactly the leak that kept `omo -p` alive.

const PRINT_RUN = join(import.meta.dir, "__fixtures__", "print-run.ts")
const BRIDGE_RUN = join(import.meta.dir, "__fixtures__", "bridge-run.ts")
const PRINT_RUN_BOUND_MS = 90_000

let watch: ServerWatch | undefined
let machine: BuiltinChildMachine | undefined

afterEach(() => {
  for (const server of watch?.servers ?? []) {
    server.closeAllConnections()
    server.close()
  }
  watch?.stop()
  watch = undefined
  machine?.cleanup()
  machine = undefined
})

function listeningPorts(servers: ServerWatch): number[] {
  return servers.servers.filter((server) => server.listening).map(loopbackPort)
}

async function stillOpen(ports: readonly number[]): Promise<number[]> {
  const open = await Promise.all(ports.map(async (port) => ((await acceptsConnections(port)) ? [port] : [])))
  return open.flat()
}

type BridgeRun = {
  readonly bridges: number
  readonly stillListening: number
  readonly stillOpen: number
  readonly startError?: string
}

function bridgeTimeline(stderr: string): string {
  return stderr
    .split("\n")
    .filter((line) => line.startsWith(TIMELINE_PREFIX))
    .join("\n")
}

// AC1/AC3 run in a fresh process: a shared test process can already hold module state from other
// files (an earlier codemode load), which hides the bridge from a listen hook armed later.
async function bridgeRun(scenario: "ac1" | "ac3" | "kernel-exit" | "probe-exit") {
  const run = await runFixtureScript(BRIDGE_RUN, scenario, PRINT_RUN_BOUND_MS)
  if (run.exit !== 0) throw new Error(`bridge run ${scenario} did not exit cleanly (${run.exit}): ${run.stderr}`)
  const result = JSON.parse(run.stdout) as BridgeRun
  const expectedBridges = scenario === "probe-exit" ? 0 : 1
  if (result.bridges !== expectedBridges || result.stillListening !== 0 || result.stillOpen !== 0)
    console.error(`#16604 bridge timeline for ${scenario}:\n${bridgeTimeline(run.stderr)}`)
  return { result, stderr: run.stderr }
}

function printRun(turn: "succeeds" | "fails"): Promise<BoundedRun> {
  return runFixtureScript(PRINT_RUN, turn, PRINT_RUN_BOUND_MS)
}

describe("in-process child teardown shuts down its extensions (#9413)", () => {
  test.each([
    [
      "#9413 AC1: disposing an in-process child that loaded the builtin extensions runs its session_shutdown handlers and closes its codemode bridge, leaving no listening socket",
      "ac1",
    ],
    ["#16604: the session keeps its bridge until disposal after abrupt Python kernel exit", "kernel-exit"],
  ] as const)(
    "%s",
    async (_name, scenario) => {
      // when: a real child with the builtin extensions settles its turn and is disposed
      const { result, stderr } = await bridgeRun(scenario)

      // then: the bridge survived until idle, and after teardown nothing listens or accepts
      if (scenario === "kernel-exit") expect(stderr).toContain("kernel exited")
      expect(result).toEqual({ bridges: 1, stillListening: 0, stillOpen: 0 })
    },
    PRINT_RUN_BOUND_MS + 30_000,
  )

  test.each(["succeeds", "fails"] as const)(
    "#9413 AC2: a print run that delegates one in-process task to a child that %s exits with code 0 within the bound",
    async (turn) => {
      // when: the run delegates one in-process task, tears it down, and returns from the top level
      const run = await printRun(turn)

      // then: nothing the child left behind keeps the process alive
      expect({ exit: run.exit, stderr: run.exit === 0 ? "" : run.stderr }).toEqual({ exit: 0, stderr: "" })
      expect(JSON.parse(run.stdout)).toEqual({ status: turn === "succeeds" ? "completed" : "error" })
    },
    PRINT_RUN_BOUND_MS + 30_000,
  )

  test.each([
    [
      "#9413 AC3: discardUnstartedChildSession gives a child whose handle never started the same shutdown, closing its codemode bridge",
      "ac3",
    ],
    ["#16604: a failed Python probe fails bridge setup and shuts down the unadmitted session", "probe-exit"],
  ] as const)(
    "%s",
    async (_name, scenario) => {
      // when: setup fails either before the bridge opens or during handle construction
      const { result, stderr } = await bridgeRun(scenario)

      // then: the start error survives shutdown, and any bridge that opened was closed
      if (scenario === "probe-exit") {
        expect(stderr).toContain("extension emit session_shutdown reason=quit")
        expect(stderr).not.toContain("waitForIdle start")
        expect(result).toEqual({
          bridges: 0,
          stillListening: 0,
          stillOpen: 0,
          startError: expect.stringContaining("No py interpreter is available"),
        })
      } else {
        expect(result).toEqual({
          bridges: 1,
          stillListening: 0,
          stillOpen: 0,
          startError: "handle construction failed",
        })
      }
    },
    PRINT_RUN_BOUND_MS + 30_000,
  )

  test("a hung session_shutdown handler does not block child teardown past the host budget", async () => {
    // given: a child with an extension whose session_shutdown handler never settles, under a 300ms budget
    machine = await createBuiltinChildMachine()
    const senpi = await loadSenpiBarrel()
    // The runner reads the shutdown budget from a fresh SettingsManager.create(cwd, agentDir) at each session_shutdown,
    // never from the session's own settings manager, so the budget goes into this machine's agent settings on disk.
    const budgetWriter = senpi.SettingsManager.create(machine.cwd, machine.agentDir)
    budgetWriter.setSessionShutdownHandlerTimeoutMs(300)
    await budgetWriter.flush()
    expect(budgetWriter.drainErrors()).toEqual([])
    const runnerView = senpi.SettingsManager.create(machine.cwd, machine.agentDir, { projectTrusted: true })
    expect(runnerView.getSessionShutdownHandlerTimeoutMs()).toBe(300)
    const settingsManager = senpi.SettingsManager.inMemory()
    let shutdownSignal: AbortSignal | undefined
    const hangsOnShutdown = (pi: ExtensionAPI): void => {
      pi.on("session_shutdown", (event) => {
        shutdownSignal = event.signal
        return new Promise<void>(() => undefined)
      })
    }
    const session = await openBoundSession({
      cwd: machine.cwd,
      agentDir: machine.agentDir,
      model: machine.model,
      modelRuntime: machine.modelRuntime,
      modelRegistry: machine.modelRegistry,
      settingsManager,
      sessionManager: senpi.SessionManager.inMemory(),
      resourceLoader: new senpi.DefaultResourceLoader({
        cwd: machine.cwd,
        agentDir: machine.agentDir,
        settingsManager,
        noExtensions: true,
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
        noContextFiles: true,
        extensionFactories: [{ name: "hangs-on-shutdown", factory: hangsOnShutdown }],
      }),
    })
    let disposed = false
    const dispose = session.dispose.bind(session)
    session.dispose = () => {
      disposed = true
      dispose()
    }
    const handle = createRestoredChildHandle({ workEvidence: "none-pending", taskId: "hung-child", session })
    const shutdownErrors: ExtensionError[] = []
    const stopWatchingErrors = session.extensionRunner.onError((error) => {
      if (error.event === "session_shutdown") shutdownErrors.push(error)
    })

    // when: teardown waits only for the budget, never for the hung handler
    await handle.dispose()
    stopWatchingErrors()

    // then: the handler was asked to stop at the budget, and the session was still disposed
    expect(shutdownSignal?.aborted).toBe(true)
    expect(disposed).toBe(true)
    // and the runner reported exactly one expiry, of the configured 300ms budget rather than its 10s default
    expect(
      shutdownErrors.map((error) => ({
        extensionPath: error.extensionPath,
        budgetMs: Number(/handler timed out after (\d+)ms/.exec(error.error)?.[1]),
      })),
    ).toEqual([{ extensionPath: expect.stringContaining("hangs-on-shutdown"), budgetMs: 300 }])
  }, 120_000)
})
