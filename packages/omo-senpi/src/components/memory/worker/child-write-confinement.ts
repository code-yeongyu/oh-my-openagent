import { realpathSync, writeFile } from "@oh-my-opencode/memory-core/fs"
import { basename, dirname, join } from "node:path"

export const CHILD_WRITE_CONFINEMENT_FILENAME = "write-confinement.mjs"

/**
 * The reflection or dream child may write only inside its own worktree (MEMORY_DIR), outside its `.git`, plus the
 * commit message file the harness reads (#17576). The child sees absolute paths of the parent memory repository in
 * its transcript; an edit there lands outside the run, which then ends `no_changes` and leaves the parent dirty, so
 * every later memory write is refused. The OS sandbox grants only the active run's worktree and session dir, but it
 * does not run under `sandbox: "off"`, an unavailable sandbox under `"auto"`, or on Windows; this extension holds
 * everywhere.
 *
 * It is loaded with `--extension` even under `--no-extensions` (senpi loads explicit paths either way), so it never
 * depends on omo's own extension, which is off inside the child. Built-in `edit`/`write` are confined via senpi's
 * filesystem policy (`pi.registerFilesystemPolicy`, canonical symlink-resolved target right before I/O, non-bypassable
 * by approval modes; hosts without that API fall back to blocking every `edit`/`write` fail-closed). When extensions
 * are enabled (`loadExtensions: true`) on GPT models, senpi's `gpt-apply-patch` swaps `edit`/`write` for `apply_patch`,
 * which writes directly without consulting the filesystem policy; a `tool_call` handler mirrors `gpt-apply-patch`'s
 * exact parser (`parser.ts`/`text.ts`) and confines every Add/Update/Delete/Move target to the same canonical boundary.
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

const CONFINEMENT_MODULE = `import { lstatSync, realpathSync } from "node:fs"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"

function insideTree(root, target) {
  const rest = relative(root, target)
  if (rest === "" || rest === ".." || rest.startsWith(".." + sep) || isAbsolute(rest)) return false
  return rest.split(sep)[0].toLowerCase() !== ".git"
}

function allowed(target) {
  return target === ROOTS.commitMessage || insideTree(ROOTS.root, target)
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

const BEGIN_PATCH = "*** Begin Patch"
const END_PATCH = "*** End Patch"
const EOF_MARKER = "*** End of File"
const FILE_HEADERS = [
  ["add", "*** Add File: "],
  ["delete", "*** Delete File: "],
  ["update", "*** Update File: "],
]
const MOVE_MARKER = "*** Move to: "

function parseFileHeader(line) {
  const trimmed = line.trim()
  for (const [kind, marker] of FILE_HEADERS) {
    if (trimmed.startsWith(marker)) return { kind, path: trimmed.slice(marker.length) }
  }
  return undefined
}

function parseMoveTo(line) {
  const trimmed = line.trimEnd()
  return trimmed.startsWith(MOVE_MARKER) ? trimmed.slice(MOVE_MARKER.length) : undefined
}

function parseApplyPatchOps(rawInput) {
  const raw =
    typeof rawInput === "string"
      ? rawInput
      : rawInput && typeof rawInput === "object" && typeof rawInput.input === "string"
        ? rawInput.input
        : undefined
  if (raw === undefined) return { ok: false, reason: "the patch input is missing" }
  const lf = raw.replace(/\\r\\n/g, "\\n").replace(/\\r/g, "\\n").trim()
  const heredoc = lf.match(/^(?:cat\\s+)?<<['"]?(\\w+)['"]?\\s*\\n([\\s\\S]*?)\\n\\1\\s*$/)
  const normalized = (heredoc?.[2] ?? lf).trim()
  const lines = normalized.split("\\n")
  const endIndex = lines[lines.length - 1]?.trim() === END_PATCH ? lines.length - 1 : -1
  if (lines[0]?.trim() !== BEGIN_PATCH || endIndex < 0) {
    return { ok: false, reason: "the patch envelope is invalid" }
  }
  const ops = []
  let index = 1
  while (index < endIndex) {
    const line = (lines[index] ?? "").trim()
    if (line === "") {
      index++
      continue
    }
    const header = parseFileHeader(line)
    if (!header) return { ok: false, reason: "the patch contains an invalid hunk header" }
    if (header.kind === "add") {
      ops.push({ kind: "add", path: header.path })
      index++
      while (index < endIndex) {
        const nextLine = lines[index] ?? ""
        if (nextLine.trim().startsWith("*** ")) break
        if (!nextLine.startsWith("+")) return { ok: false, reason: "the add hunk is malformed" }
        index++
      }
      continue
    }
    if (header.kind === "delete") {
      ops.push({ kind: "delete", path: header.path })
      index++
      continue
    }
    ops.push({ kind: "update", path: header.path })
    index++
    const movePath = parseMoveTo(lines[index] ?? "")
    if (movePath !== undefined) {
      ops.push({ kind: "move", from: header.path, path: movePath })
      index++
    }
    let chunks = 0
    while (index < endIndex) {
      const nextLine = lines[index] ?? ""
      if (nextLine.trim() === "") {
        index++
        continue
      }
      if (nextLine.startsWith("*** ")) break
      if (!nextLine.startsWith("@@") && chunks > 0) {
        return { ok: false, reason: "the update hunk is malformed" }
      }
      if (nextLine.startsWith("@@")) {
        while (index < endIndex) {
          const ctxLine = lines[index] ?? ""
          if (ctxLine === "@@" || ctxLine.startsWith("@@ ")) {
            index++
            continue
          }
          break
        }
      }
      let parsedLines = 0
      while (index < endIndex) {
        const hunkLine = lines[index] ?? ""
        if (hunkLine === EOF_MARKER) {
          if (parsedLines === 0) return { ok: false, reason: "the update hunk is empty" }
          index++
          break
        }
        if (hunkLine.startsWith("@@") || hunkLine.startsWith("*** ")) break
        const prefix = hunkLine[0]
        if (prefix === undefined || prefix === " " || prefix === "-" || prefix === "+") {
          parsedLines++
          index++
        } else if (parsedLines > 0) {
          break
        } else {
          return { ok: false, reason: "the update hunk contains an unexpected line" }
        }
      }
      if (parsedLines === 0) return { ok: false, reason: "the update hunk is empty" }
      chunks++
    }
    if (chunks === 0 && movePath === undefined) return { ok: false, reason: "the update hunk is empty" }
  }
  if (ops.length === 0) return { ok: false, reason: "the patch contains no file operations" }
  return { ok: true, ops }
}

function refusalMessage(target) {
  return (
    "Writes outside this run's memory worktree are refused: " +
    target +
    " is not under MEMORY_DIR=" +
    ROOTS.memoryDir +
    ". Make the change under MEMORY_DIR (the same repository-relative path), and the harness commits it."
  )
}

export default function confineReflectionChildWrites(pi) {
  const registered =
    typeof pi.registerFilesystemPolicy === "function"
      ? pi.registerFilesystemPolicy({
          check({ operation, canonicalPath }) {
            if (operation !== "write" || allowed(resolve(canonicalPath))) return { allow: true }
            return { allow: false, reason: refusalMessage(canonicalPath) }
          },
        })
      : undefined
  const policyApplied = registered !== undefined && registered?.applied !== false

  pi.on("tool_call", (event, ctx) => {
    if (event.toolName === "apply_patch") {
      const parsed = parseApplyPatchOps(event.input)
      if (!parsed.ok) {
        return {
          block: true,
          reason: "apply_patch refused: " + parsed.reason + ". Only files under MEMORY_DIR=" + ROOTS.memoryDir + " can be changed.",
        }
      }
      try {
        const cwd = ctx?.cwd ?? process.cwd()
        for (const op of parsed.ops) {
          if (op.path.length === 0) return { block: true, reason: refusalMessage("(empty path)") }
          const target = realTarget(resolve(cwd, op.path))
          if (!allowed(target)) return { block: true, reason: refusalMessage(op.path) }
          if (op.kind === "delete" && target === ROOTS.commitMessage) {
            return {
              block: true,
              reason: "apply_patch refused: cannot delete COMMIT_MESSAGE_PATH; only files under MEMORY_DIR=" + ROOTS.memoryDir + " can be deleted.",
            }
          }
          if (op.kind === "move" && realTarget(resolve(cwd, op.from)) === ROOTS.commitMessage) {
            return {
              block: true,
              reason: "apply_patch refused: cannot move COMMIT_MESSAGE_PATH; update it in place or edit files under MEMORY_DIR=" + ROOTS.memoryDir + ".",
            }
          }
        }
        return undefined
      } catch (error) {
        return {
          block: true,
          reason:
            "apply_patch refused: the patch paths could not be checked (" +
            (error?.code ?? String(error)) +
            "). Only files under MEMORY_DIR=" +
            ROOTS.memoryDir +
            " can be changed.",
        }
      }
    }
    if (!policyApplied && (event.toolName === "edit" || event.toolName === "write")) {
      return { block: true, reason: "This senpi cannot confine writes to MEMORY_DIR, so the reflection child may not write." }
    }
    return undefined
  })
}
`
