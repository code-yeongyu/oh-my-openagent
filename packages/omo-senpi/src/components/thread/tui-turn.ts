import { createHmac } from "node:crypto"
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { readFile, rename, rm, stat, writeFile } from "node:fs/promises"
import { controlSocketSecretPath } from "./endpoint-registry"
import type { ThreadHostSession } from "./tools/ports"

// A turn may spend minutes awaiting a tool. Only progress on the TUI's own event loop renews
// this proof: a stopped process (including ^Z) cannot look busy forever.
export const TUI_TURN_TTL_MS = 15_000
const REFRESH_MS = 3_000

function signature(key: Uint8Array, payload: string): string {
  return createHmac("sha256", key).update("omo-tui-turn-v1\0").update(payload).digest("hex")
}

/** One ephemeral record next to the private, per-incarnation control socket. No transcript or key on disk here. */
export function tuiTurnPublisher(
  socket: string,
  session: { durableId: string; sessionPath: () => string | null; cwd?: string },
  log: (message: string) => void,
  files: {
    writeFile: (path: string, data: string, options: { mode: number; flag: string }) => Promise<void>
    rename: (from: string, to: string) => Promise<void>
    rm: (path: string, options: { force: boolean }) => Promise<void>
  } = { writeFile, rename, rm },
) {
  const path = socket + ".turn"
  const temp = path + ".tmp"
  // Not `temp`: an unfinished refresh must not fail the next turn's exclusive create.
  const refreshTemp = path + ".new"
  let timer: ReturnType<typeof setInterval> | undefined
  let key: Uint8Array | undefined
  let published = false
  let warned = false
  let generation = 0
  let refreshing = false
  let due = false
  function record(): string {
    if (key === undefined) {
      const current = readFileSync(controlSocketSecretPath(socket))
      if (current.length !== 32) throw new Error("invalid control key")
      key = current
    }
    const payload = JSON.stringify({
      pid: process.pid,
      at: Date.now(),
      sessionId: session.durableId,
      sessionPath: session.sessionPath(),
      cwd: session.cwd ?? process.cwd(),
    })
    return signature(key, payload) + "\n" + payload
  }
  const report = (action: string) => log(`thread gateway: could not ${action} the TUI turn heartbeat`)
  function warn() {
    if (!warned) report("publish")
    warned = true
  }
  // Call it before changing the record: a rename that has not run yet then finds no source and cannot undo the change.
  function abandonRefresh() {
    generation++
    due = false
    if (refreshing) rmSync(refreshTemp, { force: true })
  }
  // Synchronous: the provider can block the event loop right after this returns (#16631).
  function publish() {
    published = true
    try {
      abandonRefresh()
      try {
        writeFileSync(temp, record(), { mode: 0o600, flag: "wx" })
        renameSync(temp, path)
      } catch (error) {
        rmSync(temp, { force: true })
        throw error
      }
      warned = false
    } catch {
      warn()
    }
  }
  // A slow disk can hold a write or a rename for seconds, so a renewal never waits for one on the event loop.
  // Renewals do not overlap: ticks during a slow one leave a single renewal due.
  async function refresh() {
    due = true
    if (refreshing) return
    refreshing = true
    while (due) {
      due = false
      const current = generation
      try {
        await files.writeFile(refreshTemp, record(), { mode: 0o600, flag: "wx" })
        if (current === generation) {
          await files.rename(refreshTemp, path)
          warned = false
          continue
        }
      } catch {
        if (current === generation) warn()
      }
      await files.rm(refreshTemp, { force: true }).catch(() => {})
    }
    refreshing = false
  }
  return {
    publish,
    start() {
      if (timer !== undefined) return
      // Extension-initiated turns can skip the preflight hook.
      publish()
      timer = setInterval(refresh, REFRESH_MS)
      timer.unref()
    },
    stop() {
      if (!published) return
      published = false
      clearInterval(timer)
      timer = undefined
      try {
        abandonRefresh()
        rmSync(path, { force: true })
        rmSync(temp, { force: true })
      } catch {
        report("remove")
      }
    },
  }
}

/** Never infer activity from a PID, a socket file, or a recent transcript write alone. */
export async function readTuiTurn(
  socket: string,
  now: () => number = Date.now,
  readKey: (socket: string) => Uint8Array = (path) => readFileSync(controlSocketSecretPath(path)),
): Promise<ThreadHostSession | undefined> {
  try {
    const raw = await readFile(socket + ".turn", "utf8")
    const payload = raw.slice(65)
    const key = readKey(socket)
    if (key.length !== 32 || raw[64] !== "\n" || signature(key, payload) !== raw.slice(0, 64)) return
    const { pid, at, sessionId, sessionPath, cwd } = JSON.parse(payload)
    if (!Number.isSafeInteger(pid) || pid <= 0 || !Number.isSafeInteger(at)) return
    if (typeof sessionId !== "string" || !sessionId || typeof cwd !== "string") return
    if (!(await stat(socket)).isSocket()) return
    const age = now() - at
    if (age < 0 || age >= TUI_TURN_TTL_MS) return
    process.kill(pid, 0)
    return {
      sessionId,
      cwd,
      ...(typeof sessionPath === "string" ? { sessionPath } : {}),
      kind: "interactive",
      activity: "running",
    }
  } catch {
    return undefined
  }
}
