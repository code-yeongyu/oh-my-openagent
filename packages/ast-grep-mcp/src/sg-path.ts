// Finds the sg binary for a tool call. When nothing on the machine works, the first call downloads the pinned
// release into the omo runtime dir, so the tools work on a new server without a manual install.

import { mkdir } from "node:fs/promises"
import { setTimeout as delay } from "node:timers/promises"
import lockfile from "proper-lockfile"
import {
  astGrepRuntimeDir,
  provisionSgBinary,
  resolveSgBinarySync,
  type SgProvisionOptions,
  type SgResolverOptions,
} from "@oh-my-opencode/utils"
import { omoHomeDir } from "@oh-my-opencode/utils/home-directory"

// The engine gives up on a tool call after 60 s, so waiting and downloading together end before that.
const PROVISION_DEADLINE_MS = 45_000
const LOCK_RETRY_MS = 250
const OFFLINE_ENV_NAMES = ["OMO_OFFLINE", "SENPI_OFFLINE", "PI_OFFLINE"] as const

export interface SgPathOptions {
  readonly provision?: (options: SgProvisionOptions) => Promise<string>
  readonly resolver?: SgResolverOptions
}

/**
 * One failed download is remembered for the life of the server: on a machine without network every later call answers
 * at once instead of waiting for the deadline again.
 */
export function createSgPathResolver(options: SgPathOptions = {}): (signal?: AbortSignal) => Promise<string> {
  const { provision = provisionSgBinary, resolver = {} } = options
  let failure: string | undefined

  return async (signal) => {
    let resolution = resolveSgBinarySync(resolver)
    if (!resolution.found && failure === undefined) {
      try {
        await provisionUnderLock(provision, resolver, signal)
        resolution = resolveSgBinarySync(resolver)
        if (!resolution.found) failure = "the downloaded binary does not run on this system"
      } catch (error) {
        signal?.throwIfAborted()
        failure = error instanceof Error ? error.message : String(error)
      }
    }
    if (resolution.found) return resolution.path
    const { hints, message } = resolution.error
    throw Object.assign(new Error(message), { hints: [`Automatic install failed: ${failure}`, ...hints] })
  }
}

/** Each session runs its own server, so the lock is between processes: the later ones use what the first one placed. */
async function provisionUnderLock(
  provision: (options: SgProvisionOptions) => Promise<string>,
  resolver: SgResolverOptions,
  callSignal: AbortSignal | undefined,
): Promise<void> {
  const { arch, env = process.env, homeDir, platform } = resolver
  if (OFFLINE_ENV_NAMES.some((name) => env[name] !== undefined)) throw new Error("offline mode is on")

  const deadline = AbortSignal.timeout(PROVISION_DEADLINE_MS)
  const signal = callSignal === undefined ? deadline : AbortSignal.any([callSignal, deadline])
  const targetDir = astGrepRuntimeDir(omoHomeDir(env, homeDir), platform, arch)
  await mkdir(targetDir, { recursive: true })
  const release = await acquireLock(targetDir, signal)
  try {
    signal.throwIfAborted()
    if (resolveSgBinarySync(resolver).found) return
    await provision({ arch, platform, signal, targetDir })
  } finally {
    await release().catch(() => {})
  }
}

async function acquireLock(targetDir: string, signal: AbortSignal): Promise<() => Promise<void>> {
  for (;;) {
    signal.throwIfAborted()
    try {
      return await lockfile.lock(targetDir, {
        realpath: false,
        stale: 10_000,
        // A lock lost to a long pause costs a second download at most: the binary is renamed into place when complete.
        onCompromised: () => {},
      })
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ELOCKED")) throw error
    }
    await delay(LOCK_RETRY_MS)
  }
}
