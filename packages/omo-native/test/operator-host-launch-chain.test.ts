import { describe, expect, test } from "bun:test"
import { join } from "node:path"
import {
  applyEngineTrustRestore,
  buildTrustLaunchEnvironment,
  classifyTrustArrival,
  type EngineTrustMarker,
} from "@code-yeongyu/senpi/engine-trust"
import { takeRawHostLaunch } from "../bin/lib/host-launch.js"
import { launchOperatorHost } from "../operator-host-launch"
import { reexecProvisionedRuntime } from "../provisioned-handoff"

// #15696: `omo host ensure` on the operator socket with a private-fd table re-executed itself without end.
// Each simulated process runs the compiled entry's real decisions in order: the trust stage (adopt an addressed
// generation, else import one and re-exec through reexecProvisionedRuntime), then the raw-launch check, then the
// operator launch hop. Only process creation is injected, so a chain is counted instead of forked.
const PLATFORM = "linux"
const GENERATION_CAP = 8
const ARGS = ["host", "ensure", "--json", "--policy", "never", "--socket", "/agent/rpc/rpc.sock"]
const REUSE = `${JSON.stringify({ action: "reuse", socket: "/agent/rpc/rpc.sock", pid: 42 })}\n`
const generation: EngineTrustMarker = {
  v: 1,
  file: "/trust/generation.pem",
  sha256: "b".repeat(64),
  user: null,
  owner: "standalone",
  automatic: "os",
  fallbackReason: null,
  defaults: null,
  restore: {},
}
type Answer = { status: number; stdout: string }
type SpawnOptions = { env?: NodeJS.ProcessEnv } | undefined

function simulate(options: { refuseAdoptionAt?: number } = {}) {
  let nextPid = 100
  const children: number[] = []
  const execs: number[] = []
  let engineRuns = 0

  async function spawn(ppid: number, env: NodeJS.ProcessEnv): Promise<Answer> {
    if (children.length >= GENERATION_CAP) throw new Error(`unbounded chain: ${children.length} children spawned`)
    const pid = nextPid++
    children.push(pid)
    return runProcess(pid, ppid, { ...env })
  }

  async function runProcess(pid: number, ppid: number, env: NodeJS.ProcessEnv): Promise<Answer> {
    const arrival = classifyTrustArrival(env, PLATFORM)
    if (arrival.marker.kind !== "addressed" || pid === options.refuseAdoptionAt) {
      let answer: Answer = { status: 1, stdout: "" }
      await reexecProvisionedRuntime("/runtime/omo", {
        argv: ARGS,
        env: buildTrustLaunchEnvironment(env, { marker: generation, hop: true, platform: PLATFORM }),
        platform: PLATFORM,
        identity: { pid, parentPid: ppid },
        execve: () => execs.push(pid),
        run: async (_file: string, _argv: string[], spawnOptions: SpawnOptions) => {
          answer = await spawn(pid, spawnOptions?.env ?? {})
          return answer
        },
        propagate: () => {},
      })
      return answer
    }
    applyEngineTrustRestore(env, arrival.marker.marker.restore, PLATFORM)
    if (takeRawHostLaunch(env, ppid)) {
      engineRuns++
      return { status: 0, stdout: REUSE }
    }
    return launcherHop(pid, env, arrival.marker.marker)
  }

  async function launcherHop(pid: number, env: NodeJS.ProcessEnv, marker: EngineTrustMarker): Promise<Answer> {
    const answer = await launchOperatorHost(ARGS, "/runtime", {
      env,
      pid,
      marker,
      run: async (_file: string, _argv: string[], spawnOptions: SpawnOptions) => spawn(pid, spawnOptions?.env ?? {}),
      propagate: () => {},
      // The plugin root the launcher compares with is join(execDir, "plugin"), so it carries the host's separators.
      observe: async () => ({ launch_profile: { core: { extensions: [join("/runtime", "plugin")] } } }),
    })
    return { status: answer.exitCode, stdout: answer.stdout }
  }

  // The desktop's launch: the launcher already adopted its generation, so its own env no longer carries it.
  const launch = () => launcherHop(1, { SENPI_PRIVATE_FDS: '{"memory-sync":null}' }, generation)
  return { launch, children, execs, engineRuns: () => engineRuns }
}

describe("operator host ensure with a private-fd table (#15696)", () => {
  test("the marked child adopts the launcher's generation and reaches the engine: two processes in all", async () => {
    // given: a launch whose private-fd table forces every re-exec to be a spawned child
    const run = simulate()

    // when: the launcher runs host ensure against the operator socket
    const answer = await run.launch()

    // then: one child answers with the engine's reuse, and nothing re-executes
    expect(run.children).toHaveLength(1)
    expect(run.engineRuns()).toBe(1)
    expect(run.execs).toEqual([])
    expect(answer.status).toBe(0)
    expect(JSON.parse(answer.stdout)).toMatchObject({ action: "reuse", pid: 42, productPlugin: "loaded" })
  })

  test("a marked child that must still re-exec for trust stays the marked launch: one extra process, no new hop", async () => {
    // given: the marked child cannot adopt (its adoption check fails), so its trust stage re-execs as a spawn
    const run = simulate({ refuseAdoptionAt: 100 })

    // when
    const answer = await run.launch()

    // then: the re-exec'd image is still the raw launch and goes straight to the engine
    expect(run.children).toHaveLength(2)
    expect(run.engineRuns()).toBe(1)
    expect(JSON.parse(answer.stdout)).toMatchObject({ action: "reuse", pid: 42 })
  })
})
