import { spawn, type ChildProcess } from "node:child_process"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"

import { readProcessStartIdentity } from "../../platform/native-process"
import type { TaskRecordStore } from "../../store"
import { cleanupProjects, FakeRegistry, seedRecord, settings } from "./lifecycle-fakes"
import { createTaskLifecycle } from "../create"
import { NO_HOST_ENDPOINT } from "../host-session"
import { createSteeringEngine } from "../../steering/engine"

const children: ChildProcess[] = []
export function cleanupRound4(): void {
  for (const child of children.splice(0)) {
    try {
      child.kill("SIGKILL")
    } catch {}
  }
  cleanupProjects()
}
export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
export async function waitUntil(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10))
}
export function currentBoot(): string | undefined {
  if (process.platform !== "linux") return undefined
  return readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim()
}
export function bootField(): { child_boot?: string } {
  const boot = currentBoot()
  return boot === undefined ? {} : { child_boot: boot }
}
export function stamp(store: TaskRecordStore, id: string, fields: Record<string, string | undefined>): void {
  store.mutate(id, (record) => ({ ...record, ...fields }) as typeof record)
}
export function pidOf(child: ChildProcess): number {
  if (child.pid === undefined) throw new Error("missing child pid")
  return child.pid
}
export function startOf(pid: number): string {
  const start = readProcessStartIdentity(pid)
  if (start === null) throw new Error("missing start identity")
  return start
}
export async function spawnReal(command: string): Promise<ChildProcess> {
  const script = "process.title='senpi-rpc'; console.log('READY'); setInterval(()=>{},1000)"
  const child = spawn(command, ["-e", script], { stdio: ["ignore", "pipe", "ignore"] })
  children.push(child)
  await new Promise<void>((resolve, reject) => {
    let out = ""
    const timer = setTimeout(() => reject(new Error("child did not start: " + command)), 5000)
    child.stdout?.on("data", (chunk) => {
      out += String(chunk)
      if (out.includes("READY")) {
        clearTimeout(timer)
        resolve()
      }
    })
    child.once("exit", () => {
      clearTimeout(timer)
      resolve()
    })
  })
  return child
}
export function lifecycleFor(
  store: TaskRecordStore,
  options: {
    signaller?: { isAlive(pid: number): boolean; signal(pid: number, signal: "SIGTERM" | "SIGKILL"): void }
    orphanKillDelayMs?: number
  } = {},
) {
  return createTaskLifecycle({
    hostEndpoint: NO_HOST_ENDPOINT,
    store,
    registry: new FakeRegistry(),
    config: settings({ ttl_ms: 1 }),
    now: () => 10_000,
    orphanKillDelayMs: options.orphanKillDelayMs ?? 20,
    ...(options.signaller === undefined ? {} : { signaller: options.signaller }),
  })
}
export function engineFor(store: TaskRecordStore, lifecycle: ReturnType<typeof createTaskLifecycle>) {
  return createSteeringEngine({
    store,
    liveHandle: () => undefined,
    reserveForRevive: () => ({ ok: true, commit: () => undefined, release: () => undefined }),
    dequeuePending: () => false,
    destruction: lifecycle,
    runStatsSnapshot: () => undefined,
    now: () => Date.parse("2026-10-29T00:00:00.000Z"),
  })
}
export function addArtifact(store: TaskRecordStore, id: string): string {
  const artifact = join(store.stateDir, "children", id, "artifact.txt")
  mkdirSync(dirname(artifact), { recursive: true })
  writeFileSync(artifact, "keep")
  return artifact
}
export function expired(store: TaskRecordStore, id: string, pid: number): void {
  seedRecord(store, {
    task_id: id,
    status: "completed",
    execution_mode: "process",
    pid,
    residency_state: "rpc_detached",
    updated_at: "1970-01-01T00:00:00.000Z",
    notified_epoch: 0,
  })
}
export function fakeSignaller(pid: number, onSignal?: (signal: "SIGTERM" | "SIGKILL") => void) {
  const signals: string[] = []
  let isAlive = true
  return {
    signals,
    setAlive(value: boolean) {
      isAlive = value
    },
    signaller: {
      isAlive: (probe: number) => probe === pid && isAlive,
      signal: (probe: number, signal: "SIGTERM" | "SIGKILL") => {
        signals.push(probe + ":" + signal)
        onSignal?.(signal)
      },
    },
  }
}
