import { createHash } from "node:crypto"
import { closeSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"

export interface CrashMarkerIo {
  readonly pid: number
  readonly isAlive: (pid: number) => boolean
  readonly now: () => Date
}

export interface AbnormalExit {
  readonly startedAt: string
}

export const isProcessAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
}

/**
 * One marker file per interactive OmO process under `<stateDir>/feedback/running/<pid>.json`. A clean stop removes it; a
 * marker whose process is gone at the next launch means that run ended abnormally. A launch claims a stale marker by
 * exclusively creating `<stateDir>/feedback/claims/<fingerprint>` (the marker's name and contents) before reporting it,
 * so when launches race for the same marker only the one whose create succeeds reports it and removes it: each abnormal
 * exit is reported at most once. A rename is no claim here: on Windows two launches that opened the same marker can
 * both rename it. Claims are the same `wx` claim-then-report the telemetry crash records use.
 */
export function createCrashMarker(stateDir: () => string, io: CrashMarkerIo) {
  const feedbackDir = () => join(stateDir(), "feedback")
  const runningDir = () => join(feedbackDir(), "running")
  const claimsDir = () => join(feedbackDir(), "claims")
  const prefsPath = () => join(feedbackDir(), "crash-prompt.json")
  let own: string | undefined

  return {
    takeAbnormalExits(): AbnormalExit[] {
      let names: string[]
      try {
        names = readdirSync(runningDir())
      } catch {
        return []
      }
      const exits: AbnormalExit[] = []
      const live = new Set<string>()
      mkdirSync(claimsDir(), { recursive: true, mode: 0o700 })
      for (const name of names) {
        const pid = Number(name.replace(/\.json$/, ""))
        if (!Number.isInteger(pid) || pid === io.pid || io.isAlive(pid)) continue
        const path = join(runningDir(), name)
        const contents = readMarker(path)
        if (contents === undefined) continue
        const fingerprint = createHash("sha256").update(name).update("\0").update(contents).digest("hex")
        live.add(fingerprint)
        const claim = join(claimsDir(), fingerprint)
        if (!claimExclusively(claim)) {
          // Another launch owns this exit. A claim a day old whose marker is still here lost its claimant mid-way.
          if (ageMs(claim, io.now()) > STALE_CLAIM_MS) rmSync(path, { force: true })
          continue
        }
        let startedAt = "an unknown time"
        try {
          const recorded: unknown = Reflect.get(Object(JSON.parse(contents)), "startedAt")
          if (typeof recorded === "string") startedAt = recorded
        } catch {
          // An unreadable marker is still a run that never stopped cleanly; only its start time is unknown.
        }
        rmSync(path, { force: true })
        exits.push({ startedAt })
      }
      pruneClaims(claimsDir(), live, io.now())
      return exits
    },
    markRunning(): () => void {
      mkdirSync(runningDir(), { recursive: true, mode: 0o700 })
      own = join(runningDir(), `${io.pid}.json`)
      writeFileSync(own, JSON.stringify({ pid: io.pid, startedAt: io.now().toISOString() }), { mode: 0o600 })
      return markerRemoval(own)
    },
    markStopped(): void {
      if (own !== undefined) rmSync(own, { force: true })
      own = undefined
    },
    askingDisabled(): boolean {
      try {
        return Reflect.get(Object(JSON.parse(readFileSync(prefsPath(), "utf8"))), "dontAsk") === true
      } catch {
        return false
      }
    },
  }
}

/** Holds only the marker's path: the process's stop listener keeps it, and must keep nothing of a session. */
const markerRemoval = (path: string) => (): void => rmSync(path, { force: true })

/** A claim outlives its marker by a day, so a launch that listed the marker just before it was removed still finds it. */
const STALE_CLAIM_MS = 24 * 60 * 60 * 1000

/** The marker's text, "" when it exists but cannot be read, or undefined when another launch already removed it. */
function readMarker(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8")
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? undefined : ""
  }
}

/** `wx` is an atomic exclusive create on every platform: exactly one launch succeeds for a fingerprint. */
function claimExclusively(path: string): boolean {
  try {
    closeSync(openSync(path, "wx", 0o600))
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false
    throw error
  }
}

function ageMs(path: string, now: Date): number {
  try {
    return now.getTime() - statSync(path).mtimeMs
  } catch {
    return 0
  }
}

function pruneClaims(dir: string, live: ReadonlySet<string>, now: Date): void {
  for (const name of readdirSync(dir)) {
    if (!live.has(name) && ageMs(join(dir, name), now) > STALE_CLAIM_MS) rmSync(join(dir, name), { force: true })
  }
}
