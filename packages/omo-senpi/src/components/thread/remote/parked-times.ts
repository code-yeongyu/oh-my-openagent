import { commandWaitMs } from "../../call-budget/call-deadline"
import { isRecord, replyData } from "./remote-ops"
import type { RemoteSessionRow, RemoteSessionsPort } from "./ports"

const LOOKUP_MS = 2_000
const READERS = 4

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
  const until = Date.now() + commandWaitMs(LOOKUP_MS)
  const times = new Map<RemoteSessionRow, RemoteSessionRow>()
  const jobs: Array<() => Promise<void>> = []
  for (const [device, ids] of wanted) {
    jobs.push(async () => {
      const { keys } = await endpoints(device)
      for (const endpoint of keys) {
        jobs.push(async () => {
          const waitMs = until - Date.now()
          if (!ids.size || waitMs <= 0) return
          const answer = await port.endpointCommand(
            device,
            { type: "list_sessions", observe: true, include_workers: true },
            { endpoint, waitMs },
          )
          if (answer.kind !== "ok") return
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
        })
      }
    })
  }
  const worker = async () => {
    while (jobs.length && Date.now() < until) {
      // Permission or transport loss must not discard the authenticated summary.
      await jobs
        .shift()?.()
        .catch(() => undefined)
    }
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      Promise.all(Array.from({ length: READERS }, worker)),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, Math.max(0, until - Date.now()))
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
  return rows.map((row) => times.get(row) ?? row)
}
