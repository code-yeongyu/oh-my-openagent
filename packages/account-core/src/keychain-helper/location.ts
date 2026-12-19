import { readdirSync } from "node:fs"
import { basename, dirname, join, posix } from "node:path"
import { omoHomeDir } from "@oh-my-opencode/utils/home-directory"
import { fileURLToPath } from "node:url"
import type { SignatureVerdict } from "./signature"

export type HelperLocation =
  | { readonly kind: "found"; readonly path: string }
  | { readonly kind: "missing" }
  | { readonly kind: "invalid"; readonly rejected: readonly string[] }

/**
 * Helper placement contract for installers (including dori-web's `system/omo-installer.ts`):
 * an installed `omo` must ship `omo-keychain` beside that binary. The two candidates every store-inlining bundle
 * tries first, relative to its own file (design 1, shape A):
 * `<two levels up>/bin/darwin/omo-keychain` (the omo-ai package, the compiled payload), then `<two levels up>/omo-keychain`
 * (the desktop runtime directory).
 */
export function bundleCandidates(moduleUrl: string): readonly string[] {
  const root = dirname(dirname(dirname(fileURLToPath(moduleUrl))))
  return [join(root, "bin", "darwin", "omo-keychain"), join(root, "omo-keychain")]
}

/** Every candidate in trust-neutral search order; each one is still pinned and signature-verified by `locateHelper`. */
export function storeCandidates(input: {
  readonly registered: readonly string[]
  readonly moduleUrl: string
  readonly execPath: string
  readonly home: string
}): readonly string[] {
  const executableAdjacent = basename(input.execPath) === "omo" ? [join(dirname(input.execPath), "omo-keychain")] : []
  return [
    ...input.registered,
    ...bundleCandidates(input.moduleUrl),
    // dori-web installs ~/.doribot/omo/omo and ~/.doribot/omo/omo-keychain together.
    // A missing adjacent helper is reported as a closed `missing`/`unavailable` result by locateHelper;
    // never fall back to PATH or an untrusted environment override.
    ...executableAdjacent,
    ...(new URL(input.moduleUrl).pathname.startsWith("/$bunfs/")
      ? [join(dirname(input.execPath), "omo-keychain")]
      : []),
    ...machineCandidates(input.home),
  ]
}

// A release runtime directory: semver core with an optional dot-separated prerelease (omo-native release-version.ts).
const RELEASE = /^([0-9]+)\.([0-9]+)\.([0-9]+)(?:-([0-9A-Za-z]+(?:\.[0-9A-Za-z]+)*))?$/

/** Newest release first: the semver core, then a release before its own prereleases, then the prerelease text. */
function newestFirst(left: string, right: string): number {
  const a = RELEASE.exec(left)
  const b = RELEASE.exec(right)
  if (a === null || b === null) return 0
  for (const part of [1, 2, 3]) {
    const order = Number(b[part]) - Number(a[part])
    if (order !== 0) return order
  }
  if (a[4] === undefined || b[4] === undefined) return a[4] === undefined ? (b[4] === undefined ? 0 : -1) : 1
  return b[4].localeCompare(a[4], "en", { numeric: true })
}

/** The release versions a standalone omo provisioned under `~/.omo/binary-runtime/`; none when it has none. */
function standaloneRuntimeVersions(home: string): readonly string[] {
  try {
    return readdirSync(posix.join(omoHomeDir(process.env, home, posix), "binary-runtime"))
  } catch {
    return []
  }
}

/**
 * Other signature-valid copies on this machine, tried after the bundle's own (addendum rows 9 and 10): the desktop
 * app's copies, a bun-global omo-ai install, and each runtime a standalone omo provisioned, whose signed helper sits
 * beside its binary (`binary-runtime/<version>/omo-keychain`, newest release first). A dev build's own helper is
 * unsigned, so these are the copies it can use (#13749). These are macOS paths, so they are joined with POSIX
 * separators on every host.
 */
export function machineCandidates(
  home: string,
  arch: string = process.arch,
  runtimeVersions: readonly string[] = standaloneRuntimeVersions(home),
): readonly string[] {
  const runtimeArch = arch === "arm64" ? "arm64" : "x64"
  const standalone = runtimeVersions
    .filter((version) => RELEASE.test(version))
    .sort(newestFirst)
    .map((version) => posix.join(omoHomeDir(process.env, home, posix), "binary-runtime", version, "omo-keychain"))
  return [
    `/Applications/OmO.app/Contents/Resources/omo-runtime/darwin-${runtimeArch}/omo-keychain`,
    posix.join(
      home,
      "Applications",
      "OmO.app",
      "Contents",
      "Resources",
      "omo-runtime",
      `darwin-${runtimeArch}`,
      "omo-keychain",
    ),
    posix.join(home, ".bun", "install", "global", "node_modules", "omo-ai", "bin", "darwin", "omo-keychain"),
    ...standalone,
  ]
}

/**
 * The first candidate that exists AND passes the signature check. A missing candidate is skipped. A present candidate
 * that fails the check is never used and is reported; the search continues only to other verified copies (addendum
 * row 10 amends v9's "refuse, never fall through" to exactly this). Never PATH, never an environment variable.
 */
export async function locateHelper(
  candidates: readonly string[],
  verify: (path: string) => Promise<SignatureVerdict>,
): Promise<HelperLocation> {
  const rejected: string[] = []
  for (const path of candidates) {
    const verdict = await verify(path)
    if (verdict === "valid") return { kind: "found", path }
    if (verdict === "invalid") rejected.push(path)
  }
  return rejected.length === 0 ? { kind: "missing" } : { kind: "invalid", rejected }
}
