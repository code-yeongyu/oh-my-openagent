import { existsSync, realpathSync } from "node:fs"
import { dirname, isAbsolute, relative, sep } from "node:path"

/**
 * `--bytecode` stores the precompiled bytecode of the bundled graph, so a launch skips parsing it (#13440): a boot
 * took 880 ms p50 on Linux x64 and 214 ms on darwin-arm64 before, 202 ms and 33 ms after. Depth 1 compiles only the
 * outermost function level ahead of time; it keeps nearly all of the gain at about half the size of full depth, which
 * cannot fit the budget because the senpi worker entries in the same compile get bytecode too. ESM output is required:
 * the entry awaits at the top level. It lives here, with no imports beyond node:, so the relocated-worker check
 * (compiled-worker.yml) can copy this file and its test without the repository's dependencies.
 * `--trim` removes unused runtime APIs (72,318,144 bytes on Linux x64 with Bun 1.5.0).
 */
export const RELEASE_COMPILE_ARGS = ["--trim", "--bytecode", "--format=esm", "--bytecode-depth=1"] as const

// Each entry is the file the engine's exported subpath resolves to, never a path into its per-file tree.
const SENPI_COMPILE_ENTRIES = [
  // The shared-session worker.
  { define: "SENPI_RPC_SESSION_WORKER_ENTRY", specifier: "@code-yeongyu/senpi/session-worker" },
  // The kill guard's judge, imported by URL from codemode kernels (senpi#5358).
  { define: "SENPI_KILL_GUARD_ENTRY", specifier: "@code-yeongyu/senpi/kill-guard" },
  // The permission system's path identity resolver; without it path rules match by spelling only.
  { define: "SENPI_PATH_IDENTITY_WORKER_ENTRY", specifier: "@code-yeongyu/senpi/path-identity-worker" },
] as const

function resolveEntry(specifier: string, repoRoot: string): string | undefined {
  try {
    const resolved = Bun.resolveSync(specifier, repoRoot)
    return existsSync(resolved) ? realpathSync(resolved) : undefined
  } catch {
    // An engine without the export (or no engine) compiles without that entry, as before.
    return undefined
  }
}

/** Bun entry names are relative to --root, not to the relocated executable's cwd. */
export function senpiWorkerCompileArgs(repoRoot: string): string[] {
  const entries = SENPI_COMPILE_ENTRIES.flatMap(({ define, specifier }) => {
    const entry = resolveEntry(specifier, repoRoot)
    return entry === undefined ? [] : [{ define, entry }]
  })
  if (entries.length === 0) return []
  let root = realpathSync(repoRoot)
  // Bun embeds the physical entry name, including .bun store paths. Linked
  // development engines outside the repo need a root containing every entry.
  const escapesRoot = (): boolean => entries.some(({ entry }) => relative(root, entry).startsWith(`..${sep}`))
  while (escapesRoot()) root = dirname(root)
  const args = [`--root=${root}`]
  for (const { define, entry } of entries) {
    const name = relative(root, entry)
    if (isAbsolute(name)) throw new Error("The wrapper and engine entries must share a filesystem root")
    args.push(`--define=${define}=${JSON.stringify(`./${name.split(sep).join("/")}`)}`)
  }
  return [...args, ...entries.map(({ entry }) => entry)]
}
