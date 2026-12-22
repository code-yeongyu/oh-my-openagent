import { writeStateFile } from "@oh-my-opencode/account-core/state-file-store"
import { createHmac, randomBytes } from "node:crypto"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { isAbsolute, join } from "node:path"

const FILE = "consent.json"

/** What the host's permission rules say today. `ask` is not an approval. */
export type TierDecision = "allow" | "ask" | "deny"

/**
 * The user's decisions the engine is told about. Neither a full-access session nor an allowed eval belongs here: only
 * the rules for `computer:read` and `computer:exec` give a tier, and the foreground needs its own confirm.
 */
export interface ConsentDecisions {
  readonly settings: { readonly enabled: boolean; readonly stopHotkey?: string }
  readonly permissions: { readonly read: TierDecision; readonly exec: TierDecision }
}

export interface ConsentHandover {
  /** For the engine's launch environment and nothing else: it holds the key of the seal. */
  readonly env: Readonly<Record<string, string>>
  /** Why nothing could be handed over, for the host's log. The engine then starts read-only and says so itself. */
  readonly failure?: unknown
  /** Replaces the file. When that fails the file is removed, which the engine reads as read-only, and this rejects. */
  readonly update: (decisions: ConsentDecisions) => Promise<void>
  /** For when the engine has ended. A later `update` writes nothing. */
  readonly remove: () => Promise<void>
}

/** The engine reads exactly these members (`consent/file.rs`); the settings have no app scope to add yet. */
function view({ settings, permissions }: ConsentDecisions) {
  const tiers = [
    { name: "computer:read", decision: permissions.read },
    { name: "computer:exec", decision: permissions.exec },
  ]
  return {
    computerUse: settings.enabled,
    foreground: "policy",
    apps: { allow: [], deny: [] },
    scope: null,
    grants: tiers.filter(({ decision }) => decision === "allow").map(({ name }) => name),
    fullAccess: false,
    tampered: false,
    foregroundInputLock: false,
    stopHotkey: settings.stopHotkey ?? null,
  }
}

/** The file's text: the view under its revision, and an HMAC over exactly those bytes. */
export function sealConsent(key: Buffer, revision: number, decisions: ConsentDecisions): string {
  const body = JSON.stringify({ revision, view: view(decisions) })
  return JSON.stringify({ seal: createHmac("sha256", key).update(body).digest("hex"), body })
}

function userRuntimeDir(uid: number): string {
  if (process.platform === "darwin") return tmpdir()
  const named = process.env.XDG_RUNTIME_DIR
  return named !== undefined && isAbsolute(named) ? named : `/run/user/${uid}`
}

/** The engine is launched without a file and reads only. */
const nothing = (failure?: unknown): ConsentHandover => ({
  env: {},
  failure,
  update: async () => {},
  remove: async () => {},
})

/**
 * Writes the user's decisions for one engine, completely before it is launched. It never stands in the way of the launch:
 * a container or an SSH session may have no runtime directory, and an engine without a file still reads. Windows has no
 * check of the file's owner and access list in the engine yet, so nothing is written there.
 */
export async function handOverConsent(decisions: ConsentDecisions, runtimeDir?: string): Promise<ConsentHandover> {
  const uid = process.getuid?.()
  if (uid === undefined) return nothing()
  let directory: string
  try {
    directory = await mkdtemp(join(runtimeDir ?? userRuntimeDir(uid), "omo-computer-consent-"))
  } catch (error) {
    return nothing(error)
  }
  const key = randomBytes(32)
  let revision = 0
  let removed = false
  let last: Promise<void> = Promise.resolve()

  // One after the other: the file that stands is the last decision.
  const queued = (step: () => Promise<void>): Promise<void> => {
    const done = last.then(step)
    last = done.catch(() => undefined)
    return done
  }
  const update = (next: ConsentDecisions) =>
    queued(async () => {
      if (removed) return
      revision += 1
      try {
        await writeStateFile(directory, FILE, sealConsent(key, revision, next), uid)
      } catch (error) {
        await rm(join(directory, FILE), { force: true })
        throw error
      }
    })
  const remove = () =>
    queued(async () => {
      removed = true
      await rm(directory, { recursive: true, force: true })
    })

  try {
    await update(decisions)
  } catch (error) {
    await remove()
    return nothing(error)
  }
  return {
    env: { OMO_COMPUTER_CONSENT_FILE: join(directory, FILE), OMO_COMPUTER_CONSENT_KEY: key.toString("hex") },
    update,
    remove,
  }
}
