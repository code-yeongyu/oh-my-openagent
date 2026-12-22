import { execFileSync } from "node:child_process"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"

import { removeTree } from "../../../../../test-support/remove-tree"
import { hostDaemonDir } from "../../runners/rpc-host/host-daemon-dir"

const PID_KEYS = ["pid", "targetPid", "target_pid", "supervisorPid", "supervisor_pid", "hostPid", "host_pid"] as const
const DEFAULT_EXIT_TIMEOUT_MS = 15_000
const POLL_INTERVAL_MS = 20

function readPositiveOtherPid(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 1 || value === process.pid) return undefined
  return value
}

export function collectSupervisedHostPids(daemonDir: string, seedPids: readonly number[] = []): number[] {
  const pids = new Set<number>()
  for (const seed of seedPids) {
    const valid = readPositiveOtherPid(seed)
    if (valid !== undefined) pids.add(valid)
  }

  const walk = (dir: string): void => {
    if (!existsSync(dir)) return
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(full)
        continue
      }
      if (!entry.name.endsWith(".pid") && !entry.name.endsWith(".json")) continue
      try {
        const parsed: unknown = JSON.parse(readFileSync(full, "utf8"))
        if (typeof parsed !== "object" || parsed === null) continue
        for (const key of PID_KEYS) {
          const valid = readPositiveOtherPid(Reflect.get(parsed, key))
          if (valid !== undefined) pids.add(valid)
        }
      } catch {
        continue
      }
    }
  }

  walk(daemonDir)
  return [...pids]
}

export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return !(error instanceof Error && "code" in error && error.code === "ESRCH")
  }
}

export function describeLivePid(pid: number): string {
  if (process.platform === "linux") {
    try {
      const raw = readFileSync(`/proc/${pid}/cmdline`, "utf8").replaceAll("\0", " ").trim()
      if (raw.length > 0) return `pid=${pid} cmd=${raw}`
    } catch {
      return `pid=${pid} cmd=<unreadable>`
    }
  }
  try {
    const raw = execFileSync("ps", ["-o", "args=", "-p", String(pid)], { encoding: "utf8", timeout: 1_000 }).trim()
    if (raw.length > 0) return `pid=${pid} cmd=${raw}`
  } catch {
    return `pid=${pid} cmd=<unreadable>`
  }
  return `pid=${pid} cmd=<unknown>`
}

export async function waitForPidsExit(pids: readonly number[], timeoutMs = DEFAULT_EXIT_TIMEOUT_MS): Promise<void> {
  const deadline = Date.now() + timeoutMs
  let remaining = pids.filter((pid) => isProcessAlive(pid))
  while (remaining.length > 0 && Date.now() < deadline) {
    await new Promise<void>((resolve) => setTimeout(resolve, POLL_INTERVAL_MS))
    remaining = remaining.filter((pid) => isProcessAlive(pid))
  }
  if (remaining.length > 0) {
    const details = remaining.map((pid) => describeLivePid(pid)).join("; ")
    throw new Error(`supervised host process(es) did not exit within ${timeoutMs}ms: ${details}`)
  }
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

export async function teardownSupervisedHost(input: SupervisedHostTeardownInput): Promise<void> {
  const daemonDir = hostDaemonDir(input.agentDir, input.socket)
  const beforePids = collectSupervisedHostPids(daemonDir, [input.ensuredPid])

  input.release?.()
  await input
    .stopHost({ socket: input.socket, agentDir: input.agentDir, force: true, immediate: true })
    .catch(() => undefined)

  const allPids = collectSupervisedHostPids(daemonDir, beforePids)
  await waitForPidsExit(allPids, input.timeoutMs ?? DEFAULT_EXIT_TIMEOUT_MS)
  await removeTree(input.root)
}
