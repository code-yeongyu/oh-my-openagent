import { RELEASE_VERSION } from "./release-version"

/** `latest` moves only to promoted releases; `beta` follows the newest release of either kind. */
export type UpdateChannel = "latest" | "beta"

const STABLE_CHANNEL = "https://get.omo.dev/channels/latest"

async function answerOf(url: string): Promise<string | undefined> {
  try {
    const response = await fetch(url, { headers: { "User-Agent": "omo" }, signal: AbortSignal.timeout(15_000) })
    return response.ok ? (await response.text()).trim() : undefined
  } catch (error) {
    // Unreachable or timed out: the caller reports it.
    if (error instanceof Error) return undefined
    throw error
  }
}

/**
 * The version promoted to stable, from the same source as the installer. No other is asked: it could name an older release. A beta is published as a plain
 * X.Y.Z and promoted later (docs/reference/release-process.md), so neither its version nor its GitHub release
 * tells whether it is stable (#17678).
 */
export async function fetchStableVersion(): Promise<string> {
  const mirrored = await answerOf(STABLE_CHANNEL)
  if (mirrored !== undefined && RELEASE_VERSION.test(mirrored)) return mirrored
  throw new Error("get.omo.dev does not name the newest stable release right now, try again later")
}
