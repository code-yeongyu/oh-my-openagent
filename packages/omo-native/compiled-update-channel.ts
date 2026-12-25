import { releaseVersionOf } from "./compiled-update-install"
import { RELEASE_VERSION } from "./release-version"

/** `latest` moves only to promoted releases; `beta` follows the newest release of either kind. */
export type UpdateChannel = "latest" | "beta"

const STABLE_CHANNEL = "https://get.omo.dev/channels/latest"
const NPM_DIST_TAGS = "https://registry.npmjs.org/-/package/omo-ai/dist-tags"

async function answerOf(url: string): Promise<string | undefined> {
  try {
    const response = await fetch(url, { headers: { "User-Agent": "omo" }, signal: AbortSignal.timeout(15_000) })
    return response.ok ? (await response.text()).trim() : undefined
  } catch (error) {
    // Unreachable or timed out: the caller asks the next source, and reports when none answers.
    if (error instanceof Error) return undefined
    throw error
  }
}

function npmLatest(text: string): string | undefined {
  try {
    const latest: unknown = Reflect.get(Object(JSON.parse(text)), "latest")
    return typeof latest === "string" ? releaseVersionOf(latest) : undefined
  } catch (error) {
    if (error instanceof SyntaxError) return undefined
    throw error
  }
}

/**
 * The version promoted to stable, from the same two sources as the installer. A beta is published as a plain
 * X.Y.Z and promoted later (docs/reference/release-process.md), so neither its version nor its GitHub release
 * tells whether it is stable (#17678).
 */
export async function fetchStableVersion(): Promise<string> {
  const mirrored = await answerOf(STABLE_CHANNEL)
  if (mirrored !== undefined && RELEASE_VERSION.test(mirrored)) return mirrored
  const tags = await answerOf(NPM_DIST_TAGS)
  const tagged = tags === undefined ? undefined : npmLatest(tags)
  if (tagged !== undefined && RELEASE_VERSION.test(tagged)) return tagged
  throw new Error("neither get.omo.dev nor npm names the newest stable release")
}
