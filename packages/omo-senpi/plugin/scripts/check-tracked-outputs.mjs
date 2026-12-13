import { spawnSync } from "node:child_process"
import { isAbsolute, relative, sep } from "node:path"

/**
 * Every canonical generated output must be in the git index and not matched by an ignore rule (#9568): an output that
 * is generated but untracked passes a content check on `dev` and only surfaces when the release commit adds it. The
 * index and the ignore policy are both read, so a force-added file under an ignore rule is still reported.
 * @param {string} repoRoot
 * @param {readonly string[]} outputs
 * @returns {{ ok: false, reason: "untracked-output" | "ignored-output", output: string } | undefined}
 */
export function checkTrackedOutputs(repoRoot, outputs) {
  if (outputs.length === 0) return undefined
  const paths = outputs.map((output) => {
    const path = relative(repoRoot, output)
    if (path === "" || path === ".." || path.startsWith(`..${sep}`) || isAbsolute(path))
      throw new Error(`Generated output is outside the repository: ${output}`)
    return path.split(sep).join("/")
  })
  const ignored = new Set(
    gitPaths(repoRoot, ["check-ignore", "--no-index", "-z", "--stdin"], `${paths.join("\0")}\0`, [0, 1]),
  )
  const tracked = new Set(gitPaths(repoRoot, ["--literal-pathspecs", "ls-files", "--cached", "-z", "--", ...paths]))
  for (const [index, path] of paths.entries()) {
    if (ignored.has(path)) return { ok: false, reason: "ignored-output", output: outputs[index] }
    if (!tracked.has(path)) return { ok: false, reason: "untracked-output", output: outputs[index] }
  }
  return undefined
}

function gitPaths(repoRoot, args, input, acceptedStatuses = [0]) {
  const result = spawnSync("git", ["-C", repoRoot, ...args], {
    input,
    encoding: "utf8",
    windowsHide: true,
    timeout: 30_000,
    maxBuffer: 4 * 1024 * 1024,
  })
  if (result.error !== undefined || result.signal !== null || !acceptedStatuses.includes(result.status))
    throw new Error(
      `Cannot verify generated outputs: git ${args[0]} failed (status=${result.status}, signal=${result.signal})`,
      { cause: result.error },
    )
  return result.stdout.split("\0").filter(Boolean)
}
