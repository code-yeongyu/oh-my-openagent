import { spawn } from "node:child_process"
import { writeSync } from "@oh-my-opencode/memory-core/fs"
import { join } from "node:path"
import { supervisorDeadline } from "./supervisor-deadline"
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
  const deadline = supervisorDeadline(runDir, manifest)
  const platform = getSupervisorRuntimePlatform()
  let finishGuard: (() => void) | undefined
  if (platform === "posix") {
    // No model exists yet and the guard may not even be reading commands. Only the
    // detached bootstrap can enforce this deadline without relying on the handshake.
    const stopStartup = () => {
      try {
        deadline.record()
      } finally {
        signalOwnSupervisorGroup(process.pid, "SIGKILL")
      }
    }
    const cancelStartup = scheduleSupervisorDeadline(manifest.hardDeadlineAt, stopStartup)
    try {
      finishGuard = await (await import("./supervisor-group-guard")).startGroupGuard(entry)
      if (readSupervisorClockNow() >= manifest.hardDeadlineAt || deadline.fired()) stopStartup()
    } finally {
      cancelStartup()
    }
  }
  // TerminateProcess on the model alone leaves its descendants alive. Kill the model's whole tree
  // so a terminated reflection cannot keep working after its worktree is reaped.
  let treeKill: Promise<boolean> | undefined
  const killModelTree = () => {
    treeKill ??= terminateSupervisorWin32Tree(child.pid)
  }
  let graceKill: ReturnType<typeof setTimeout> | undefined
  // The grace runs on a monotonic timer from the moment the deadline fired, so a clock that
  // steps back during termination cannot postpone the forced kill.
  const armGraceKill = () => {
    graceKill ??= setTimeout(() => {
      if (platform === "win32") taskkillTree(process.pid)
      else signalOwnSupervisorGroup(process.pid, "SIGKILL")
    }, manifest.terminationGraceMs)
  }
  const cancelKill = () => clearTimeout(graceKill)
  // A plain TERM is not a timeout. A TERM backed by the supervisor's deadline must keep
  // its grace bound even if the supervisor dies and this clock never sees the crossing.
  const cascadeGraceful = () => {
    if (platform === "win32" || process.platform === "win32") killModelTree()
    else if (deadline.fired()) armGraceKill()
  }
  // Before the model starts: a deadline TERM that comes first would end this bootstrap by default, and the guard would
  // then kill the model without its grace (#18013).
  process.on("SIGTERM", cascadeGraceful)
  process.on("SIGINT", cascadeGraceful)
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
  const cancelTerm = scheduleSupervisorDeadline(manifest.hardDeadlineAt, () => {
    armGraceKill()
    if (platform === "win32") {
      // A bare child.kill() only terminates the model CLI; its agent/tool descendants survive and
      // keep writing after the supervisor publishes timed_out. taskkill /T /F on the model kills
      // the entire tree at the deadline, while this bootstrap stays alive to record child-exit.
      try {
        deadline.record()
      } finally {
        recordSupervisorGracefulDeadline(child.pid)
        killModelTree()
      }
    } else {
      deadline.record()
      signalOwnSupervisorGroup(process.pid, "SIGTERM")
    }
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
  const timedOut = deadline.fired() || reachedDeadline(readSupervisorClockNow(), manifest.hardDeadlineAt)
  if (timedOut) deadline.record()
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
    // The POSIX model can exit on SIGTERM while descendants in our group are still running: they keep
    // the rest of the grace, and this group leader stays to enforce it without the supervisor. It ends
    // the group as soon as nothing else is left in it, since the supervisor waits for the group.
    armGraceKill()
    if (process.platform !== "win32") {
      await waitUntilOnlyOwnChildrenRemain()
      cancelKill()
      signalOwnSupervisorGroup(process.pid, "SIGKILL")
    }
    return
  }
  // The model closed in time and its exit is durable, so contain the group now, whatever the clock
  // reads by this point: the deadline may cross while the exit is being published.
  if (finishGuard) {
    cancelKill()
    // Our IPC closes on exit. The guard contains any remaining group members before
    // its own witness descriptor disappears. The model's exit is already durable.
    if (process.platform !== "win32") process.exit(0)
    finishGuard()
  }
}

/** Resolves once every other member of this group is the bootstrap's own child (the guard, or this probe). */
async function waitUntilOnlyOwnChildrenRemain(): Promise<void> {
  while (await ownGroupHasForeignMembers()) await new Promise((resolve) => setTimeout(resolve, GROUP_PROBE_INTERVAL_MS))
}

const GROUP_PROBE_INTERVAL_MS = 100

/** An unreadable process table counts as occupied: the grace kill still ends the group. */
async function ownGroupHasForeignMembers(): Promise<boolean> {
  const probe = spawn("ps", ["-A", "-o", "pid=,ppid=,pgid="], {
    stdio: ["ignore", "pipe", "ignore"],
    windowsHide: true,
  })
  let table = ""
  probe.stdout.setEncoding("utf8")
  probe.stdout.on("data", (chunk: string) => {
    table += chunk
  })
  const code = await new Promise<number | null>((resolve) => {
    probe.once("error", () => resolve(null))
    probe.once("close", resolve)
  })
  if (code !== 0) return true
  return table.split("\n").some((line) => {
    const [pid, ppid, pgid] = line.trim().split(/\s+/).map(Number)
    return pgid === process.pid && pid !== process.pid && ppid !== process.pid
  })
}

/** A clock the bootstrap cannot read counts as past the deadline, so recovery stays closed. */
function reachedDeadline(now: number, hardDeadlineAt: number): boolean {
  return !Number.isFinite(now) || now >= hardDeadlineAt
}
