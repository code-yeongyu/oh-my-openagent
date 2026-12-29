import { isAbsolute, relative, sep } from "node:path"
import { isRegenerableDevArtifact } from "../../../../script/regenerable-dev-artifacts.mjs"

/**
 * Every file emitted by the canonical build must be covered by the artifact policy.
 * Custom staging and smoke-test layouts are checked for content, not inventory membership.
 * @param {string} repoRoot
 * @param {readonly string[]} outputs
 * @returns {{ ok: false, reason: "undeclared-output", output: string } | undefined}
 */
export function checkGeneratedOutputInventory(repoRoot, outputs) {
  for (const output of outputs) {
    const path = relative(repoRoot, output)
    if (path === "" || path === ".." || path.startsWith(`..${sep}`) || isAbsolute(path))
      throw new Error(`Generated output is outside the repository: ${output}`)
    if (!isRegenerableDevArtifact(path.split(sep).join("/"))) return { ok: false, reason: "undeclared-output", output }
  }
  return undefined
}
