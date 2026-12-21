import { realpathSync, writeFile } from "@oh-my-opencode/memory-core/fs"
import { basename, dirname, join } from "node:path"

export const CHILD_WRITE_CONFINEMENT_FILENAME = "write-confinement.mjs"

/**
 * The reflection or dream child may write only inside its own worktree (MEMORY_DIR), outside its `.git`, plus the
 * commit message file the harness reads (#17576). The child sees absolute paths of the parent memory repository in
 * its transcript; an edit there lands outside the run, which then ends `no_changes` and leaves the parent dirty, so
 * every later memory write is refused. The OS sandbox no longer grants the parent repository, but it does not run
 * under `sandbox: "off"`, an unavailable sandbox under `"auto"`, or on Windows; this extension holds everywhere.
 *
 * It is loaded with `--extension` even under `--no-extensions` (senpi loads explicit paths either way), so it never
 * depends on omo's own extension, which is off inside the child. It registers a senpi filesystem policy: the
 * built-in write and edit tools ask it with the canonical target (symlinks resolved, a missing suffix reattached to
 * its nearest real parent) right before their I/O, and an approval mode cannot bypass a denial. The roots are
 * canonicalized here, where both exist, so the generated module needs nothing but path arithmetic. A host without
 * the policy API gets a `tool_call` block on every write instead, so confinement fails closed rather than open.
 */
export function writeChildWriteConfinement(
  path: string,
  input: { readonly memoryDir: string; readonly commitMessage: string },
): Promise<void> {
  const roots = {
    memoryDir: input.memoryDir,
    root: realpathSync.native(input.memoryDir),
    commitMessage: join(realpathSync.native(dirname(input.commitMessage)), basename(input.commitMessage)),
  }
  return writeFile(path, `const ROOTS = ${JSON.stringify(roots)}\n${CONFINEMENT_MODULE}`, "utf8")
}

const CONFINEMENT_MODULE = `import { isAbsolute, join, relative, resolve, sep } from "node:path"

function inside(root, target) {
  const path = relative(root, target)
  return path !== "" && path !== ".." && !path.startsWith(".." + sep) && !isAbsolute(path)
}

const gitDir = join(ROOTS.root, ".git")

function allowed(target) {
  return target === ROOTS.commitMessage || (inside(ROOTS.root, target) && target !== gitDir && !inside(gitDir, target))
}

export default function confineReflectionChildWrites(pi) {
  const registered =
    typeof pi.registerFilesystemPolicy === "function"
      ? pi.registerFilesystemPolicy({
          check({ operation, canonicalPath }) {
            if (operation !== "write" || allowed(resolve(canonicalPath))) return { allow: true }
            return {
              allow: false,
              reason:
                "Writes outside this run's memory worktree are refused: " + canonicalPath +
                " is not under MEMORY_DIR=" + ROOTS.memoryDir +
                ". Make the change under MEMORY_DIR (the same repository-relative path), and the harness commits it.",
            }
          },
        })
      : undefined
  if (registered !== undefined && registered?.applied !== false) return
  pi.on("tool_call", (event) => {
    if (event.toolName !== "edit" && event.toolName !== "write") return undefined
    return { block: true, reason: "This senpi cannot confine writes to MEMORY_DIR, so the reflection child may not write." }
  })
}
`
