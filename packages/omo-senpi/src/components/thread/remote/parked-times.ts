import { callSignal, commandWaitMs } from "../../call-budget/call-deadline"
import { isRecord, replyData } from "./remote-ops"
import type { RemoteSessionRow, RemoteSessionsPort } from "./ports"

const LOOKUP_MS = 2_000
const READERS = 4

// Enumeration adds work asynchronously. Refill every free slot when a job
// settles, including when only one device was known at the start.
function drain(jobs: Array<() => Promise<void>>, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    let running = 0
    const finish = () => {
      jobs.length = 0
      resolve()
    }
    const settled = () => {
      running--
      fill()
    }
    function fill() {
      while (!signal.aborted && running < READERS && jobs.length) {
        const job = jobs.shift()
        if (!job) break
        running++
        // A refusal or transport failure leaves that engine's summary intact.
        void job().then(settled, settled)
      }
      if (running === 0) finish()
    }
    signal.addEventListener("abort", finish, { once: true })
    fill()
  })
}

// Listing summaries carry only the last modification. A parked session with an opaque
// UUID has no embedded creation time. Ask once per engine, never once per session.
export async function parkedTimes(
  port: RemoteSessionsPort,
  rows: readonly RemoteSessionRow[],
): Promise<readonly RemoteSessionRow[]> {
  const endpoints = port.endpointKeys
  if (!endpoints) return rows
  const wanted = new Map<string, Map<string, RemoteSessionRow>>()
  for (const row of rows) {
    const id = row.durable_id
    if (row.source !== "live" || row.state !== "ended" || !id || id.length !== 36 || id[14] === "7") continue
    const device = wanted.get(row.device) ?? new Map<string, RemoteSessionRow>()
    device.set(id, row)
    wanted.set(row.device, device)
  }
  if (wanted.size === 0) return rows
  const budget = commandWaitMs(LOOKUP_MS)
  if (budget <= 0) return rows
  const until = Date.now() + budget
  const caller = callSignal()
  const controller = new AbortController()
  const { signal } = controller
  const stop = () => controller.abort()
  const times = new Map<RemoteSessionRow, RemoteSessionRow>()
  const jobs: Array<() => Promise<void>> = []
  for (const [device, ids] of wanted) {
    jobs.push(async () => {
      const { keys } = await endpoints(device, signal)
      if (signal.aborted) return
      for (const endpoint of new Set(keys)) {
        jobs.push(async () => {
          const waitMs = until - Date.now()
          if (!ids.size || waitMs <= 0) return
          const answer = await port.endpointCommand(
            device,
            { type: "list_sessions", observe: true, include_workers: true },
            { endpoint, waitMs, signal },
          )
          if (signal.aborted || answer.kind !== "ok") return
          const sessions = replyData(answer.response)["sessions"]
          if (!Array.isArray(sessions)) return
          for (const session of sessions) {
            if (!isRecord(session) || session["dormant"] !== true) continue
            const id = session["durableSessionId"]
            const created = session["createdAt"]
            const updated = session["updatedAt"]
            if (typeof id !== "string" || typeof created !== "string" || typeof updated !== "string") continue
            const row = ids.get(id)
            const createdMs = Date.parse(created)
            const updatedMs = Date.parse(updated)
            if (!row || !(createdMs >= 0 && createdMs <= updatedMs)) continue
            times.set(row, { ...row, created_ms: createdMs, updated_ms: updatedMs })
            ids.delete(id)
          }
          if (!ids.size) wanted.delete(device)
          if (!wanted.size) stop()
        })
      }
    })
  }
  const timer = setTimeout(stop, budget)
  caller?.addEventListener("abort", stop, { once: true })
  try {
    await drain(jobs, signal)
  } finally {
    clearTimeout(timer)
    caller?.removeEventListener("abort", stop)
    stop()
  }
  return rows.map((row) => times.get(row) ?? row)
}
