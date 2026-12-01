import { spawn, type SpawnOptions } from "node:child_process"
import {
  ROOT_TEST_SERIAL_QUARANTINE_PATHS,
  serialQuarantineArgs,
  testTimeoutArgs,
} from "./root-test-serial-quarantine.ts"

export interface TestFastGroup {
  readonly name: string
  readonly args: readonly string[]
}

export type SpawnTestGroup = (group: TestFastGroup) => Promise<number>

/** Injected so unit tests capture progress lines instead of printing production output. */
export type LogLine = (line: string) => void

/** Marker exported to every spawned group so a nested run refuses to recurse. */
export const REENTRY_ENV_VAR = "OMO_TEST_FAST_ACTIVE"

export function isReentry(env: Readonly<Record<string, string | undefined>>): boolean {
  return (env[REENTRY_ENV_VAR] ?? "") !== ""
}

export function childEnv(parent: Readonly<Record<string, string | undefined>>): Record<string, string | undefined> {
  return { ...parent, [REENTRY_ENV_VAR]: "1" }
}

/**
 * The fleet heavy-run wrapper's per-job test-worker budget. Each group is one `bun test` process (one worker),
 * so the budget is the number of groups that may run at once. Unset or not a positive integer means no cap.
 */
export const WORKER_BUDGET_ENV_VAR = "HEAVY_RUN_WORKERS"

export function workerBudget(env: Readonly<Record<string, string | undefined>>): number | undefined {
  const value = env[WORKER_BUDGET_ENV_VAR]?.trim() ?? ""
  return /^[1-9]\d*$/.test(value) ? Number(value) : undefined
}

export function testFastGroups(): TestFastGroup[] {
  return [
    {
      name: "opencode-memory",
      args: ["test", ...testTimeoutArgs(), "packages/omo-opencode", "packages/memory-core"],
    },
    { name: "root-rest", args: ["--config=bunfig.win2.parallel.toml", "test", ...testTimeoutArgs()] },
    { name: "senpi", args: ["test", ...testTimeoutArgs(), "packages/omo-senpi"] },
  ]
}

/**
 * The serial phase every local full run starts with. It runs the quarantine list CI
 * already enforces, from that list's own definition, before anything parallel starts.
 */
export function testFastQuarantineGroup(): TestFastGroup {
  return { name: "serial-quarantine", args: serialQuarantineArgs() }
}

/** Minimal view of a spawned child the registry needs; keeps fakes cheap in tests. */
export interface ChildHandle {
  readonly pid?: number | undefined
  kill(signal: NodeJS.Signals): boolean
}

export type KillProcessGroup = (negatedPid: number, signal: NodeJS.Signals) => void

export interface ChildRegistry {
  add(child: ChildHandle): void
  remove(child: ChildHandle): void
  /** Drops the child AND its retained group: the group's work is finished, not merely leaderless. */
  release(child: ChildHandle): void
  hasSignalTargets(): boolean
  killAll(signal: NodeJS.Signals, kill: KillProcessGroup): void
}

const SIGNAL_NUMBERS = { SIGINT: 2, SIGTERM: 15 } as const
export type TerminationSignal = keyof typeof SIGNAL_NUMBERS

const isErrnoException = (error: unknown): error is NodeJS.ErrnoException =>
  error instanceof Error && "code" in error && typeof error.code === "string"

export function signalExitCode(signal: TerminationSignal): number {
  return 128 + SIGNAL_NUMBERS[signal]
}

const SHUTDOWN_GRACE_MS = 5_000

/**
 * Forwards the parent's termination signal to every group, waits out a grace
 * period, then SIGKILLs whatever is still running. Escalation keys off the
 * registry's retained signal targets, not leader liveness: a POSIX group leader
 * routinely exits while a descendant that swallowed SIGTERM keeps draining, and
 * that descendant is exactly the orphan this guards against.
 */
export async function shutdownChildren(
  registry: ChildRegistry,
  signal: TerminationSignal,
  kill: KillProcessGroup,
  waitGrace: () => Promise<void> = () => new Promise((resolve) => void setTimeout(resolve, SHUTDOWN_GRACE_MS)),
): Promise<void> {
  registry.killAll(signal, kill)
  await waitGrace()
  if (registry.hasSignalTargets()) registry.killAll("SIGKILL", kill)
}

/**
 * Tracks group children so a parent signal takes the whole tree down with it.
 * POSIX children are spawned detached, so signalling `-pid` reaches the bun
 * process AND everything it spawned. The PGID is retained past the leader's
 * exit because the group outlives its leader; dropping it there is what lets a
 * SIGTERM-ignoring descendant escape the SIGKILL escalation. win32 has no
 * process groups, so only the live handle can kill itself.
 */
export function createChildRegistry(platform: NodeJS.Platform): ChildRegistry {
  const live = new Set<ChildHandle>()
  const retainedGroups = new Set<number>()
  const isPosix = platform !== "win32"
  let shuttingDown = false
  return {
    add: (child) => {
      live.add(child)
      if (isPosix && child.pid !== undefined) retainedGroups.add(child.pid)
    },
    remove: (child) => void live.delete(child),
    release: (child) => {
      live.delete(child)
      if (child.pid === undefined) return
      // A group is released when its phase finished normally. During a shutdown the leader's
      // exit is the signal landing, not the work ending, so the PGID must survive for the
      // SIGKILL escalation to reach a descendant that ignored it.
      if (shuttingDown) return
      retainedGroups.delete(child.pid)
    },
    hasSignalTargets: () => (isPosix ? retainedGroups.size > 0 : live.size > 0),
    killAll: (signal, kill) => {
      shuttingDown = true
      if (!isPosix) {
        for (const child of live) if (child.pid !== undefined) child.kill(signal)
        return
      }
      for (const pid of retainedGroups) {
        try {
          kill(-pid, signal)
        } catch (error) {
          // The group raced us to exit; nothing left to signal.
          if (!isErrnoException(error) || error.code !== "ESRCH") throw error
        }
      }
    },
  }
}

/** The spawn contract this script depends on; the seam unit tests substitute. */
export type SpawnGroupOptions = SpawnOptions

/** The two lifecycle events this script subscribes to, with their payloads. */
export interface ChildLifecycleEvents {
  readonly error: Error
  readonly exit: number | null
}

export interface SpawnedChild extends ChildHandle {
  once<E extends keyof ChildLifecycleEvents>(event: E, listener: (payload: ChildLifecycleEvents[E]) => void): unknown
}

export type SpawnChildProcess = (command: string, args: readonly string[], options: SpawnGroupOptions) => SpawnedChild

/** Selects node's three-argument overload; the bare `spawn` symbol carries a
 * two-argument overload that is not assignable to the seam. */
const spawnChildProcess: SpawnChildProcess = (command, args, options) => spawn(command, args, options)

/**
 * Every group child inherits the parent's stdio, carries the re-entry marker so
 * a nested run refuses to recurse, and is detached on POSIX so the registry can
 * signal its whole process group. All three are load-bearing, so the spawn call
 * is injectable and asserted rather than trusted.
 */
export function spawnInheritingStdio(
  registry: ChildRegistry,
  log: LogLine,
  spawnChild: SpawnChildProcess = spawnChildProcess,
  releaseOnExit = false,
): SpawnTestGroup {
  return (group) =>
    new Promise((resolve, reject) => {
      const child = spawnChild(process.execPath, group.args, {
        stdio: "inherit",
        env: childEnv(process.env),
        detached: process.platform !== "win32",
      })
      registry.add(child)
      child.once("error", (error) => {
        registry.remove(child)
        reject(error)
      })
      child.once("exit", (code) => {
        if (releaseOnExit) registry.release(child)
        else registry.remove(child)
        log(`[test-fast] ${group.name}: exit ${code ?? 1}`)
        resolve(code ?? 1)
      })
    })
}

/**
 * Runs the serial quarantine to completion, then every group in parallel. A
 * failed serial phase returns its own exit code and starts no group; a rejected
 * group (a failed spawn) aborts the `Promise.all` while its detached siblings
 * are still running, so the failure path shuts the survivors down before the
 * error propagates and the parent exits; otherwise those siblings outlive the
 * run as orphans.
 */
export async function runTestFast(
  spawnGroup: SpawnTestGroup,
  log: LogLine = console.log,
  shutdownSurvivors: () => void | Promise<void> = () => {},
  spawnSerialGroup: SpawnTestGroup = spawnGroup,
  maxParallelGroups: number | undefined = undefined,
): Promise<number> {
  const quarantine = testFastQuarantineGroup()
  log(`[test-fast] serial quarantine first: ${ROOT_TEST_SERIAL_QUARANTINE_PATHS.length} files`)
  const quarantineExit = await spawnSerialGroup(quarantine)
  if (quarantineExit !== 0) {
    log(`[test-fast] ${quarantine.name}: exit ${quarantineExit}; no parallel group starts`)
    return quarantineExit
  }
  const groups = testFastGroups()
  const width = Math.min(groups.length, maxParallelGroups ?? groups.length)
  const names = groups.map((group) => group.name).join(", ")
  log(
    width < groups.length
      ? `[test-fast] running ${groups.length} groups, ${width} at a time (${WORKER_BUDGET_ENV_VAR}=${width}): ${names}`
      : `[test-fast] running ${groups.length} groups in parallel: ${names}`,
  )
  try {
    const exits = await runAtMost(width, groups, spawnGroup)
    return exits.every((exit) => exit === 0) ? 0 : 1
  } catch (error) {
    await shutdownSurvivors()
    throw error
  }
}

/**
 * Runs every group with at most `width` in flight, starting them in list order. Once a spawn rejects, no further
 * group starts, so the caller's shutdown sees every group that will ever run.
 */
async function runAtMost(
  width: number,
  groups: readonly TestFastGroup[],
  spawnGroup: SpawnTestGroup,
): Promise<number[]> {
  const exits: number[] = []
  const pending = groups.entries()
  let failed = false
  const lane = async (): Promise<void> => {
    for (const [index, group] of pending) {
      if (failed) return
      try {
        exits[index] = await spawnGroup(group)
      } catch (error) {
        failed = true
        throw error
      }
    }
  }
  await Promise.all(Array.from({ length: width }, lane))
  return exits
}

if (import.meta.main) {
  if (isReentry(process.env)) {
    console.error(`[test-fast] re-entry blocked: ${REENTRY_ENV_VAR} is set; refusing to recurse`)
    process.exit(1)
  }
  const registry = createChildRegistry(process.platform)
  const killGroup: KillProcessGroup = (pid, forwarded) => void process.kill(pid, forwarded)
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => {
      console.error(`[test-fast] ${signal} received: terminating group children`)
      void shutdownChildren(registry, signal, killGroup).then(() => process.exit(signalExitCode(signal)))
    })
  }
  process.exitCode = await runTestFast(
    spawnInheritingStdio(registry, console.log),
    console.log,
    () => {
      console.error("[test-fast] group failed to start: terminating surviving groups")
      return shutdownChildren(registry, "SIGTERM", killGroup)
    },
    spawnInheritingStdio(registry, console.log, undefined, true),
    workerBudget(process.env),
  )
}
