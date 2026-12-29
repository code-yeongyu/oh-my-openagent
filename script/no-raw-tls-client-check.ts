import path from "node:path"
import { ALLOWLIST, OFFENDER_GUIDANCE, STALE_GUIDANCE } from "./no-raw-tls-client-allowlist"
import {
  type AllowlistEntry,
  type ScanItem,
  type ScanVerdict,
  collectShippedSourceFiles,
  evaluateShippedSource,
  isKnownBuiltRuntime,
  isUnderRoots,
  readSourceFile,
  WORKSPACE_ROOT,
} from "./no-raw-tls-client-scan"
import { isRegenerableDevArtifact } from "./regenerable-dev-artifacts.mjs"

// The raw TLS client guard over the whole shipped tree, run as its own check step (CI and the pre-push) instead of as
// time-limited test cases (#15162). The tests cover the scanner and this check on a small fixture corpus.

export type CheckResult = ScanVerdict & { readonly scanned: readonly string[] }

export function checkShippedTree(
  root: string,
  files: readonly string[],
  allowlist: readonly AllowlistEntry[],
  { builtRoots, ci = process.env.CI }: { readonly builtRoots?: readonly string[]; readonly ci?: string } = {},
): CheckResult {
  const scan: ScanItem[] = []
  for (const file of files) {
    const content = readSourceFile(path.join(root, file))
    if (content !== null) scan.push({ path: file, content })
  }
  const present = new Set(scan.map((item) => item.path))
  const omitMissingBuild = (file: string) =>
    !present.has(file) &&
    isKnownBuiltRuntime(file) &&
    // The built-runtime probe already checks omowright presence. Pins on other build outputs must stay
    // active in CI when the job is responsible for building that edition.
    (ci === undefined ||
      !isRegenerableDevArtifact(file) ||
      (builtRoots !== undefined && !isUnderRoots(file, builtRoots)))
  const entries = allowlist.flatMap((entry) => {
    if (omitMissingBuild(entry.file)) return []
    return entry.bundles === undefined
      ? [entry]
      : [{ ...entry, bundles: entry.bundles.filter((file) => !omitMissingBuild(file)) }]
  })
  return { ...evaluateShippedSource(scan, entries), scanned: scan.map((item) => item.path) }
}

if (import.meta.main) {
  const started = performance.now()
  const roots = process.argv.slice(2).flatMap((arg) => (arg.startsWith("--built-root=") ? [arg.slice(13)] : []))
  const builtRoots = roots.length > 0 ? roots : undefined
  const files = collectShippedSourceFiles(builtRoots)
  const result = checkShippedTree(WORKSPACE_ROOT, files, ALLOWLIST, builtRoots === undefined ? {} : { builtRoots })
  const seconds = ((performance.now() - started) / 1000).toFixed(1)
  if (result.offenders.length > 0) console.error(`${result.offenders.join("\n")}\n\n${OFFENDER_GUIDANCE}\n`)
  if (result.stale.length > 0) console.error(`${result.stale.join("\n")}\n\n${STALE_GUIDANCE}\n`)
  console.log(
    `no-raw-tls-client: ${result.scanned.length} of ${files.length} shipped files scanned in ${seconds} s; ${result.offenders.length} offenders, ${result.stale.length} stale allowlist entries`,
  )
  process.exit(result.offenders.length > 0 || result.stale.length > 0 ? 1 : 0)
}
