import { removeTree } from "../../../../../test-support/remove-tree"
import { processTree, type ProcessEntry } from "../../../../../test-support/live-process-tree"

const EXIT_TIMEOUT_MS = 15_000
const POLL_INTERVAL_MS = 20

export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return !(error instanceof Error && "code" in error && error.code === "ESRCH")
  }
}

export async function waitForExit(processes: readonly ProcessEntry[], timeoutMs = EXIT_TIMEOUT_MS): Promise<void> {
  const deadline = Date.now() + timeoutMs
  let remaining = processes.filter((entry) => isProcessAlive(entry.pid))
  while (remaining.length > 0 && Date.now() < deadline) {
    await Bun.sleep(POLL_INTERVAL_MS)
    remaining = remaining.filter((entry) => isProcessAlive(entry.pid))
  }
  if (remaining.length === 0) return
  const details = remaining.map((entry) => `pid=${entry.pid} cmd=${entry.command}`).join("; ")
  throw new Error(`supervised host process(es) did not exit within ${timeoutMs}ms: ${details}`)
}

export type SupervisedHostTeardownInput = {
  readonly root: string
  readonly agentDir: string
  readonly socket: string
  readonly ensuredPid: number
  readonly release?: () => void
  readonly stopHost: (options: {
    readonly socket: string
    readonly agentDir: string
    readonly force: boolean
    readonly immediate: boolean
  }) => Promise<unknown>
  readonly timeoutMs?: number
}

/**
 * Removes `root` only once every process of the host has exited. The tree is read before the stop because the worker
 * can sit below the process host-child.pid names and outlive it, and it writes lock files under `root` as it exits (#17676).
 */
export async function teardownSupervisedHost(input: SupervisedHostTeardownInput): Promise<void> {
  const processes = processTree([input.ensuredPid])
  input.release?.()
  await input
    .stopHost({ socket: input.socket, agentDir: input.agentDir, force: true, immediate: true })
    .catch(() => undefined)
  await waitForExit(processes, input.timeoutMs)
  await removeTree(input.root)
}
