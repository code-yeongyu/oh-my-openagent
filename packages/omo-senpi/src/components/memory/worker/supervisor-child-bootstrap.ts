import { spawn } from "node:child_process"
import { writeSync } from "@oh-my-opencode/memory-core/fs"
import { join } from "node:path"
import {
  CHILD_EXIT_FILENAME,
  readRunJson,
  writeRunJsonAtomic,
  type RunChildExit,
  type RunLaunchManifest,
} from "./run-artifacts"
import {
  getSupervisorRuntimePlatform,
  readSupervisorClockNow,
  recordSupervisorGracefulDeadline,
  scheduleSupervisorDeadline,
  signalOwnSupervisorGroup,
  taskkillTree,
  terminateSupervisorWin32Tree,
  type SupervisorChildExit,
} from "./supervisor-process-identity"

async function readRelease(): Promise<boolean> {
  for await (const chunk of process.stdin) {
    if (Buffer.byteLength(chunk) > 0) return true
  }
  return false
}

function writeBootstrapStatus(status: SupervisorChildExit): void {
  try {
    writeSync(3, `${JSON.stringify(status)}\n`)
  } catch (error) {
    if (!(error instanceof Error) || !("code" in error) || !["EPIPE", "EBADF"].includes(String(error.code))) throw error
  }
}

export async function runChildBootstrap(runDir: string, entry: string): Promise<void> {
  if (!(await readRelease())) return
  const manifest = await readRunJson<RunLaunchManifest>(join(runDir, "launch.json"))
  const platform = getSupervisorRuntimePlatform()
  let finishGuard: (() => void) | undefined
  if (platform === "posix") {
    // No model exists yet and the guard may not even be reading commands. Only the
    // detached bootstrap can enforce this deadline without relying on the handshake.
    const cancelStartup = scheduleSupervisorDeadline(manifest.hardDeadlineAt, () =>
      signalOwnSupervisorGroup(process.pid, "SIGKILL"),
    )
    try {
      finishGuard = await (await import("./supervisor-group-guard")).startGroupGuard(entry)
      if (readSupervisorClockNow() >= manifest.hardDeadlineAt) signalOwnSupervisorGroup(process.pid, "SIGKILL")
    } finally {
      cancelStartup()
    }
  }
  const child = spawn(manifest.command, [...manifest.args], {
    cwd: manifest.cwd,
    env: manifest.env,
    detached: false,
    stdio:
      platform === "posix" && process.platform !== "win32"
        ? ["ignore", "inherit", "inherit", 5]
        : ["ignore", "inherit", "inherit"],
    // The bootstrap itself runs without a console on win32, so a console-subsystem child would
    // allocate a fresh visible one for the whole run unless it is created hidden.
    windowsHide: true,
  })
  writeBootstrapStatus({ code: child.pid ?? null, signal: "MODEL_PID" })
  // TerminateProcess on the model alone leaves its descendants alive. Kill the model's whole tree
  // so a terminated reflection cannot keep working after its worktree is reaped.
  let treeKill: Promise<boolean> | undefined
  const killModelTree = () => {
    treeKill ??= terminateSupervisorWin32Tree(child.pid)
  }
  const cascadeGraceful = () => {
    if (platform === "win32" || process.platform === "win32") killModelTree()
  }
  process.on("SIGTERM", cascadeGraceful)
  process.on("SIGINT", cascadeGraceful)
  let deadlineFired = false
  let cancelKill = () => {}
  const cancelTerm = scheduleSupervisorDeadline(manifest.hardDeadlineAt, () => {
    deadlineFired = true
    // The grace runs on a monotonic timer from the moment the deadline fired, so a clock that
    // steps back during termination cannot postpone the forced kill.
    const graceKill = setTimeout(() => {
      if (platform === "win32") taskkillTree(process.pid)
      else signalOwnSupervisorGroup(process.pid, "SIGKILL")
    }, manifest.terminationGraceMs)
    cancelKill = () => clearTimeout(graceKill)
    if (platform === "win32") {
      // A bare child.kill() only terminates the model CLI; its agent/tool descendants survive and
      // keep writing after the supervisor publishes timed_out. taskkill /T /F on the model kills
      // the entire tree at the deadline, while this bootstrap stays alive to record child-exit.
      recordSupervisorGracefulDeadline(child.pid)
      killModelTree()
    } else signalOwnSupervisorGroup(process.pid, "SIGTERM")
  })
  const status = await new Promise<SupervisorChildExit>((resolve) => {
    let settled = false
    child.once("error", () => {
      if (settled) return
      settled = true
      resolve({ code: null, signal: null })
    })
    child.once("close", (code, signal) => {
      if (settled) return
      settled = true
      resolve({ code, signal })
    })
  }).finally(() => cancelTerm())
  // The model can close while taskkill is still killing its descendants, so the tree kill must
  // finish before child-exit is recorded. If it failed, record nothing: without a child exit the
  // timed-out supervisor still runs its own forced tree kill at the grace deadline.
  if (treeKill !== undefined && !(await treeKill)) {
    cancelKill()
    process.exitCode = 1
    return
  }
  const timedOut = deadlineFired || reachedDeadline(readSupervisorClockNow(), manifest.hardDeadlineAt)
  if (platform === "win32") cancelKill()
  // Durable before it is reported: a supervisor that dies after this point loses the pipe message,
  // and recovery may only trust a tip whose child is recorded as having finished cleanly in time.
  await writeRunJsonAtomic(join(runDir, CHILD_EXIT_FILENAME), {
    version: 1,
    runId: manifest.runId,
    attempt: manifest.attempt,
    code: status.code,
    signal: status.signal,
    finishedAt: new Date().toISOString(),
    timedOut,
  } satisfies RunChildExit)
  writeBootstrapStatus(status)
  if (platform === "posix" && timedOut) {
    // The POSIX model can exit on SIGTERM while descendants in our group are still running.
    // Its exit is durable, so contain the rest of the group now instead of outliving the model.
    cancelKill()
    signalOwnSupervisorGroup(process.pid, "SIGKILL")
    return
  }
  if (finishGuard && !timedOut && !reachedDeadline(readSupervisorClockNow(), manifest.hardDeadlineAt)) {
    cancelKill()
    // Our IPC closes on exit. The guard contains any remaining group members before
    // its own witness descriptor disappears. The model's exit is already durable.
    if (process.platform !== "win32") process.exit(0)
    finishGuard()
  }
}

/** A clock the bootstrap cannot read counts as past the deadline, so recovery stays closed. */
function reachedDeadline(now: number, hardDeadlineAt: number): boolean {
  return !Number.isFinite(now) || now >= hardDeadlineAt
}
