/**
 * The reflection/dream child's write boundary (#17576). The child's file tools resolve any path it names, and the OS
 * sandbox is absent on Windows, off by policy, or degraded under `auto`; a note written outside its worktree is never
 * committed and leaves the parent memory repo dirty, which blocks every later memory write. This senpi extension is
 * loaded into the child with `-e` (even under `--no-extensions`) and refuses an `edit`/`write`/`apply_patch` whose
 * target, after symlinks, is not inside `MEMORY_DIR` or is not `COMMIT_MESSAGE_PATH`. The refusal names `MEMORY_DIR`,
 * so the child can write the same note there and it still lands in the run's commit. An allowed edit/write call runs
 * on the exact absolute path that was checked: the tool never resolves the model's spelling of the path a second time.
 *
 * The source is self-contained (node built-ins only): it is written next to the run's other payload files and loaded
 * from there, outside any package.
 */
export const CHILD_WRITE_GUARD_FILENAME = "write-guard.mjs"

export const CHILD_WRITE_GUARD_SOURCE = `import { lstatSync, realpathSync } from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { fileURLToPath } from "node:url"

const UNICODE_SPACES = /[\\u00A0\\u2000-\\u200A\\u202F\\u205F\\u3000]/g

function absolutePath(raw, cwd) {
  let path = raw.replace(UNICODE_SPACES, " ")
  if (path.startsWith("@")) path = path.slice(1)
  if (path === "~") path = homedir()
  else if (path.startsWith("~/") || (process.platform === "win32" && path.startsWith("~\\\\"))) path = join(homedir(), path.slice(2))
  if (/^file:\\/\\//.test(path)) path = fileURLToPath(path)
  return resolve(cwd, path)
}

function realTarget(path) {
  const missing = []
  let existing = path
  for (;;) {
    let found = true
    try {
      lstatSync(existing)
    } catch (error) {
      if (error?.code !== "ENOENT" && error?.code !== "ENOTDIR") throw error
      found = false
    }
    if (found) return join(realpathSync.native(existing), ...missing)
    const parent = dirname(existing)
    if (parent === existing) return path
    missing.unshift(basename(existing))
    existing = parent
  }
}

function insideTree(root, path) {
  const rest = relative(root, path)
  if (rest === "" || rest === ".." || rest.startsWith(".." + sep) || isAbsolute(rest)) return false
  return rest.split(sep)[0].toLowerCase() !== ".git"
}

function applyPatchInput(input) {
  if (typeof input === "string") return input
  if (input && typeof input === "object" && typeof input.input === "string") return input.input
  return undefined
}

function applyPatchPaths(input) {
  if (typeof input !== "string") return []
  const normalized = input.replace(/\\r\\n/g, "\\n").replace(/\\r/g, "\\n")
  const heredoc = normalized.match(/^(?:cat\\s+)?<<['"]?(\\w+)['"]?\\s*\\n([\\s\\S]*?)\\n\\1\\s*$/)
  const body = heredoc?.[2] ?? normalized
  const paths = []
  const headers = [
    ["add", "*** Add File: "],
    ["update", "*** Update File: "],
    ["delete", "*** Delete File: "],
  ]
  for (const line of body.split("\\n")) {
    for (const [kind, marker] of headers) {
      if (line.startsWith(marker)) {
        paths.push({ kind, path: line.slice(marker.length) })
        break
      }
    }
    const moveMarker = "*** Move to: "
    if (line.startsWith(moveMarker)) paths.push({ kind: "move", path: line.slice(moveMarker.length) })
  }
  return paths
}

export default function (pi) {
  const memoryDir = process.env.MEMORY_DIR
  const commitMessage = process.env.COMMIT_MESSAGE_PATH
  const refuse = (tool, why) => ({
    block: true,
    reason: \`\${tool} refused: \${why}. Only files under MEMORY_DIR (\${memoryDir ?? "unset"}) can be changed; write the note at a path relative to MEMORY_DIR instead.\`,
  })
  pi.on(
    "tool_call",
    (event, ctx) => {
      if (event.toolName === "apply_patch") {
        const patchInput = applyPatchInput(event.input)
        if (!memoryDir) return refuse(event.toolName, "MEMORY_DIR is not set")
        if (patchInput === undefined) return refuse(event.toolName, "the patch input is missing")
        const paths = applyPatchPaths(patchInput)
        if (paths.length === 0) return refuse(event.toolName, "the patch contains no file paths")
        try {
          const memoryRoot = realpathSync.native(memoryDir)
          const commitTarget =
            typeof commitMessage === "string" && commitMessage.length > 0
              ? realTarget(resolve(commitMessage))
              : undefined
          for (const entry of paths) {
            const target = realTarget(absolutePath(entry.path, ctx?.cwd ?? process.cwd()))
            const allowed =
              insideTree(memoryRoot, target) || (commitTarget !== undefined && target === commitTarget)
            if (!allowed) return refuse(event.toolName, \`\${entry.path} is outside MEMORY_DIR\`)
            if (entry.kind === "delete" && commitTarget !== undefined && target === commitTarget) {
              return refuse(event.toolName, \`\${entry.path} cannot delete COMMIT_MESSAGE_PATH\`)
            }
          }
          return undefined
        } catch (error) {
          return refuse(event.toolName, \`the patch paths could not be checked (\${error?.code ?? String(error)})\`)
        }
      }
      if (event.toolName !== "edit" && event.toolName !== "write") return undefined
      const raw = event.input?.path
      if (!memoryDir) return refuse(event.toolName, "MEMORY_DIR is not set")
      if (typeof raw !== "string" || raw.length === 0) return refuse(event.toolName, "the path is missing")
      try {
        const target = realTarget(absolutePath(raw, ctx?.cwd ?? process.cwd()))
        const allowed =
          insideTree(realpathSync.native(memoryDir), target) ||
          (typeof commitMessage === "string" && commitMessage.length > 0 && target === realTarget(resolve(commitMessage)))
        if (!allowed) return refuse(event.toolName, \`\${raw} is outside MEMORY_DIR\`)
        event.input.path = target
        return undefined
      } catch (error) {
        return refuse(event.toolName, \`\${raw} could not be checked (\${error?.code ?? String(error)})\`)
      }
    },
    { tools: ["edit", "write", "apply_patch"] },
  )
}
`
