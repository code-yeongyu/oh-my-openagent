import { writeStateFile } from "@oh-my-opencode/account-core/state-file-store"
import type { EngineVariable } from "@oh-my-opencode/omo-computer-sdk"
import { createHmac, randomBytes } from "node:crypto"
import { mkdtemp, rm, truncate } from "node:fs/promises"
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
  readonly env: Readonly<Partial<Record<EngineVariable, string>>>
  /** Why nothing could be handed over, for the host's log. The engine then starts read-only and says so itself. */
  readonly failure?: unknown
  /**
   * Replaces the file. When that fails this rejects, and the old file is taken back: the engine then reads that nothing
   * is allowed. `ConsentStillStands` says that not even that worked, so the engine must not go on.
   */
  readonly update: (decisions: ConsentDecisions) => Promise<void>
  /** For when the engine has ended. A later `update` writes nothing. */
  readonly remove: () => Promise<void>
}

/** The file still says what the user has taken back. */
export class ConsentStillStands extends Error {
  readonly code = "COMPUTER_CONSENT_STILL_STANDS"

  constructor(cause: unknown) {
    super("The permissions file of the computer engine could be neither replaced nor taken back.", { cause })
    this.name = "ConsentStillStands"
  }
}

/**
 * Removes the file, or empties it where its directory lets nothing be removed. Neither needs space on a full disk, and
 * the engine trusts no file without its seal.
 */
async function takeBack(path: string): Promise<void> {
  await rm(path, { force: true }).catch(() => truncate(path))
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
        await takeBack(join(directory, FILE)).catch((stands: unknown) => {
          throw new ConsentStillStands(stands)
        })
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
