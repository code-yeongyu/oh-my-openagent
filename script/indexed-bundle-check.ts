import { resolve } from "node:path"

/**
 * Reads the bytes git's index holds for `relativePath` in `repoRoot`: what a commit ships (#15186).
 * Returns `null` when the path is not tracked in git's index.
 *
 * Checking the working tree is a tautology under CI `test-linux`, because `bun install --frozen-lockfile`
 * runs `prepare` -> `bun run build`, overwriting generated bundles on disk before `bun test` starts.
 */
export async function readIndexedBundle(repoRoot: string, relativePath: string): Promise<string | null> {
  const normalizedPath = relativePath.replaceAll("\\", "/")
  const run = Bun.spawn(["git", "show", `:${normalizedPath}`], {
    cwd: repoRoot,
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(run.stdout).text(),
    new Response(run.stderr).text(),
    run.exited,
  ])
  if (code === 0) return stdout
  if (
    code === 128 &&
    /(?:does not exist|exists on disk, but not in|invalid object name|path '.+' does not exist)/i.test(stderr)
  ) {
    return null
  }
  throw new Error(`git show :${normalizedPath} failed (${code}): ${stderr.trim()}`)
}

export async function assertIndexedBundleMatches(options: {
  readonly repoRoot: string
  readonly relativePath: string
  readonly expected: string
  readonly staleMessage: string
}): Promise<void> {
  const indexed = await readIndexedBundle(options.repoRoot, options.relativePath)
  if (indexed !== options.expected) {
    throw new Error(options.staleMessage)
  }
}

export async function writeBundleIfChanged(target: string, text: string): Promise<"current" | "updated"> {
  const resolved = resolve(target)
  const file = Bun.file(resolved)
  if ((await file.exists()) && (await file.text()) === text) {
    return "current"
  }
  await Bun.write(resolved, text)
  return "updated"
}
