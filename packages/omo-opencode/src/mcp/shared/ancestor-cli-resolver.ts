import { resolve } from "node:path"
import type { RuntimeExecutable, RuntimeExecutableResolver } from "../runtime-executable"

type SourceCandidateAvailabilityInput = {
  readonly root: string
  readonly sourcePath: string
  readonly pathExists: (path: string) => boolean
}

type AncestorCliResolverOptions = {
  readonly startDirectory: string
  readonly packageRel: string
  readonly distCliRel: string
  readonly sourceCliRel: string
  readonly pathExists: (path: string) => boolean
  readonly resolveExecutable: RuntimeExecutableResolver
  readonly isSourceCandidateAvailable?: (input: SourceCandidateAvailabilityInput) => boolean
}

export type AncestorCliCandidate = {
  readonly command: string[]
  readonly root: string
  readonly path: string
  readonly exists: boolean
  readonly runtimeAvailable: boolean
}

/** A runtime and the options its script is started with. */
export type ScriptRuntime = RuntimeExecutable & { readonly args: readonly string[] }

/**
 * Bun reads bunfig.toml, .env and tsconfig.json from the folder it starts in, which is the user's. The options point it
 * at the package's own files instead. Node reads none of them.
 */
function resolveBunRuntime(resolveExecutable: RuntimeExecutableResolver, packageRoot: string): ScriptRuntime {
  return {
    ...resolveExecutable("bun"),
    args: [
      `--config=${resolve(packageRoot, "runtime.toml")}`,
      "--no-env-file",
      `--tsconfig-override=${resolve(packageRoot, "package.json")}`,
    ],
  }
}

export function resolveJavaScriptRuntime(
  resolveExecutable: RuntimeExecutableResolver,
  packageRoot: string,
): ScriptRuntime {
  const node = resolveExecutable("node")
  return node.available ? { ...node, args: [] } : resolveBunRuntime(resolveExecutable, packageRoot)
}

export function createAncestorCliCandidates(options: AncestorCliResolverOptions): AncestorCliCandidate[] {
  const candidates: AncestorCliCandidate[] = []
  const seenPaths = new Set<string>()
  let currentDirectory = resolve(options.startDirectory)

  while (true) {
    const packageRoot = resolve(currentDirectory, options.packageRel)
    const distCliPath = resolve(currentDirectory, options.packageRel, options.distCliRel)
    if (!seenPaths.has(distCliPath)) {
      const runtime = resolveJavaScriptRuntime(options.resolveExecutable, packageRoot)
      seenPaths.add(distCliPath)
      candidates.push({
        command: [runtime.command, ...runtime.args, distCliPath, "mcp"],
        root: currentDirectory,
        path: distCliPath,
        exists: runtime.available && options.pathExists(distCliPath),
        runtimeAvailable: runtime.available,
      })
    }

    const sourceCliPath = resolve(currentDirectory, options.packageRel, options.sourceCliRel)
    if (!seenPaths.has(sourceCliPath)) {
      const runtime = resolveBunRuntime(options.resolveExecutable, packageRoot)
      const sourceCandidateAvailable =
        options.isSourceCandidateAvailable?.({
          root: currentDirectory,
          sourcePath: sourceCliPath,
          pathExists: options.pathExists,
        }) ?? true
      seenPaths.add(sourceCliPath)
      candidates.push({
        command: [runtime.command, ...runtime.args, sourceCliPath, "mcp"],
        root: currentDirectory,
        path: sourceCliPath,
        exists: runtime.available && options.pathExists(sourceCliPath) && sourceCandidateAvailable,
        runtimeAvailable: runtime.available,
      })
    }

    const parentDirectory = resolve(currentDirectory, "..")
    if (parentDirectory === currentDirectory) return candidates
    currentDirectory = parentDirectory
  }
}
