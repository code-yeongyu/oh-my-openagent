import { createHmac } from "node:crypto"
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { readFile, stat } from "node:fs/promises"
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
) {
  const path = socket + ".turn"
  const temp = path + ".tmp"
  let timer: ReturnType<typeof setInterval> | undefined
  let key: Uint8Array | undefined
  let published = false
  let warned = false
  function publish() {
    published = true
    try {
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
      try {
        writeFileSync(temp, signature(key, payload) + "\n" + payload, { mode: 0o600, flag: "wx" })
        renameSync(temp, path)
      } catch (error) {
        rmSync(temp, { force: true })
        throw error
      }
      warned = false
    } catch {
      if (!warned) log("thread gateway: could not publish the TUI turn heartbeat")
      warned = true
    }
  }
  return {
    publish,
    start() {
      if (timer !== undefined) return
      // Extension-initiated turns can skip the preflight hook.
      publish()
      timer = setInterval(publish, REFRESH_MS)
      timer.unref()
    },
    stop() {
      if (!published) return
      published = false
      clearInterval(timer)
      timer = undefined
      try {
        rmSync(path, { force: true })
        rmSync(temp, { force: true })
      } catch {
        log("thread gateway: could not remove the TUI turn heartbeat")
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
