import { AGREEMENTS_LOG_FILE, AGREEMENTS_PATH, AGREEMENT_WRITE_REFUSAL } from "@oh-my-opencode/memory-core"
import { realpathSync, writeFile } from "@oh-my-opencode/memory-core/fs"
import { basename, dirname, join } from "node:path"

export const CHILD_WRITE_CONFINEMENT_FILENAME = "write-confinement.mjs"
/** The guard leaves this file in the run directory once it is in force; senpi only warns when an extension fails to load. */
export const CHILD_CONFINEMENT_LOADED_FILENAME = "confinement-loaded"

/**
 * The reflection or dream child may write only inside its own worktree (MEMORY_DIR), outside its `.git`, plus the
 * commit message file the harness reads (#17576). It may read only there and the files prepared for the run.
 * The child sees absolute paths of the parent memory repository in
 * its transcript; an edit there lands outside the run, which then ends `no_changes` and leaves the parent dirty, so
 * every later memory write is refused. The OS sandbox grants only the active run's worktree and session dir, but it
 * does not run under `sandbox: "off"`, an unavailable sandbox under `"auto"`, or on Windows; this extension holds
 * everywhere.
 *
 * Inside the worktree it also keeps existing notes (#16207): `write` only creates files, a note marked `read_only: true`
 * stays as it is, and only a dream changes `notes/facts/`. `revert_file` takes an edit back to the run's launch commit and
 * `delete_file` deletes, so neither needs an empty `write`.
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
  input: {
    readonly memoryDir: string
    /** The run's own files the child is told to read. */
    readonly inputs: readonly string[]
    readonly commitMessage: string
    readonly baseSha: string
    readonly kind: "reflection" | "dream"
  },
): Promise<void> {
  const roots = {
    memoryDir: input.memoryDir,
    log: AGREEMENTS_LOG_FILE,
    picture: AGREEMENTS_PATH,
    refusal: AGREEMENT_WRITE_REFUSAL,
    root: realpathSync.native(input.memoryDir),
    loaded: join(realpathSync.native(dirname(input.commitMessage)), CHILD_CONFINEMENT_LOADED_FILENAME),
    inputs: [...input.inputs, input.commitMessage].map((path) =>
      join(realpathSync.native(dirname(path)), basename(path)),
    ),
    commitMessage: join(realpathSync.native(dirname(input.commitMessage)), basename(input.commitMessage)),
    baseSha: input.baseSha,
    dream: input.kind === "dream",
  }
  return writeFile(path, `const ROOTS = ${JSON.stringify(roots)}\n${CONFINEMENT_MODULE}`, "utf8")
}

const CONFINEMENT_MODULE = `import { execFileSync } from "node:child_process"
import { lstatSync, mkdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"

function insideTree(root, target) {
  const rest = relative(root, target)
  if (rest === "" || rest === ".." || rest.startsWith(".." + sep) || isAbsolute(rest)) return false
  return rest.split(sep)[0].toLowerCase() !== ".git"
}

function allowed(target) {
  return target === ROOTS.commitMessage || insideTree(ROOTS.root, target)
}

function readable(target) {
  if (under(target, ROOTS.log)) return false
  return target === ROOTS.root || insideTree(ROOTS.root, target) || ROOTS.inputs.includes(target)
}

const READING_TOOLS = ["read", "grep", "find", "ls"]

/** Whether senpi itself brings this tool. Another extension's tool of the same name asks no policy. */
function isBuiltin(pi, name) {
  const tools = typeof pi.getAllTools === "function" ? pi.getAllTools() : []
  return tools.some((tool) => tool.name === name && tool.sourceInfo?.source === "builtin" && tool.sourceInfo.path === "builtin:" + name)
}

/** An entry that cannot be resolved is left out. */
function excluded(canonicalPath) {
  try {
    return !readable(realTarget(resolve(canonicalPath)))
  } catch {
    return true
  }
}

const FACTS = "notes/facts/"
function under(target, file) {
  const path = repositoryPath(target).toLowerCase()
  return path === file || path.startsWith(file + "/")
}
function reserved(target) {
  return under(target, ROOTS.log) || under(target, ROOTS.picture)
}
const READ_ONLY = /^---\\r?\\n(?:(?!---).*\\r?\\n)*?read_only:[ \\t]*["']?true["']?[ \\t]*\\r?\\n/

function exists(target) {
  try {
    lstatSync(target)
    return true
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return false
    throw error
  }
}

function repositoryPath(target) {
  return relative(ROOTS.root, target).split(sep).join("/")
}

/** Why this run may not do that to a file it can reach, or undefined. */
function protection(action, target) {
  if (target === ROOTS.commitMessage) {
    return action === "delete" ? "The commit message file cannot be deleted or moved; overwrite it with \`write\`." : undefined
  }
  if (reserved(target)) return ROOTS.refusal
  const path = repositoryPath(target)
  if (!ROOTS.dream && path.toLowerCase().startsWith(FACTS)) {
    return path + ": only the facts writer and dreams change " + FACTS + ". Put what you learned into another note."
  }
  if (!exists(target)) return undefined
  if (action === "create") {
    return (
      path +
      " already exists, and \`write\` only creates new files. Change it with \`edit\`, take your changes back with \`revert_file\`, or remove it with \`delete_file\`."
    )
  }
  if (action === "delete" && path.toLowerCase() === "system/boundaries.md") return path + " may not be deleted or moved."
  if (lstatSync(target).isFile() && READ_ONLY.test(readFileSync(target, "utf8"))) return path + " is marked read_only: true and stays as it is."
  return undefined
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

const PATCH_ACTIONS = { add: "create", update: "change", delete: "delete" }

function git(...args) {
  return execFileSync("git", ["--literal-pathspecs", ...args], { cwd: ROOTS.root, maxBuffer: 1 << 28, windowsHide: true })
}

/** The file's content in the commit this run started from, or undefined when it is not in it. */
function launchContent(target) {
  const entry = git("ls-tree", "-z", ROOTS.baseSha, "--", repositoryPath(target)).toString("utf8")
  if (entry === "") return undefined
  const [, type, id] = entry.slice(0, entry.indexOf("\\t")).split(" ")
  if (type !== "blob") throw new Error(repositoryPath(target) + " is not a file.")
  return git("cat-file", "blob", id)
}

function revertFile(target) {
  if (reserved(target)) throw new Error(ROOTS.refusal)
  if (target === ROOTS.commitMessage) throw new Error("The commit message file is not part of the memory repository.")
  const content = launchContent(target)
  if (content !== undefined) {
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, content)
    return "Restored " + repositoryPath(target) + " to what it was when this run started."
  }
  if (!exists(target)) throw new Error(repositoryPath(target) + " did not exist when this run started, and does not now.")
  unlinkSync(target)
  return "Removed " + repositoryPath(target) + ", which this run had created."
}

function deleteFile(target) {
  const reason = protection("delete", target)
  if (reason !== undefined) throw new Error(reason)
  if (!exists(target)) throw new Error(repositoryPath(target) + " does not exist.")
  if (!lstatSync(target).isFile()) throw new Error(repositoryPath(target) + " is not a file.")
  unlinkSync(target)
  return "Deleted " + repositoryPath(target) + "."
}

function fileTool(name, description, run) {
  return {
    name,
    label: name,
    description,
    parameters: {
      type: "object",
      properties: { path: { type: "string", description: "Path of the file, absolute or relative to MEMORY_DIR" } },
      required: ["path"],
    },
    executionMode: "sequential",
    async execute(_id, { path }) {
      const target = realTarget(resolve(ROOTS.root, path))
      if (!allowed(target)) throw new Error(refusalMessage(path))
      return { content: [{ type: "text", text: run(target) }], details: undefined }
    },
  }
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

function readRefusalMessage(target) {
  return (
    "Reads outside this run's memory worktree and its input files are refused: " +
    target +
    " is not under MEMORY_DIR=" +
    ROOTS.memoryDir +
    ". For a memory file, read the same repository-relative path under MEMORY_DIR."
  )
}

export default function confineReflectionChild(pi) {
  const registered =
    typeof pi.registerFilesystemPolicy === "function"
      ? pi.registerFilesystemPolicy({
          check({ operation, canonicalPath, toolName }) {
            const target = realTarget(resolve(canonicalPath))
            if (operation !== "write") {
              return readable(target) ? { allow: true } : { allow: false, reason: readRefusalMessage(canonicalPath) }
            }
            const reason = allowed(target)
              ? protection(toolName === "write" ? "create" : "change", target)
              : refusalMessage(canonicalPath)
            return reason === undefined ? { allow: true } : { allow: false, reason }
          },
          // A link inside the worktree can lead out of it; a walk leaves such entries out.
          excludesEntry: excluded,
        })
      : undefined
  const policyApplied = registered !== undefined && registered?.applied !== false
  const walksFiltered = registered?.entryPruning === true

  pi.registerTool(
    fileTool(
      "revert_file",
      "Take back every change this run made to one memory file: restores it to its content at the start of the run, or removes it if this run created it.",
      revertFile,
    ),
  )
  pi.registerTool(fileTool("delete_file", "Delete one memory file.", deleteFile))

  pi.on("tool_call", (event, ctx) => {
    // Asked at the call: another extension can register a tool of the same name later.
    if (READING_TOOLS.includes(event.toolName) && !isBuiltin(pi, event.toolName)) {
      return { block: true, reason: "Only senpi's own " + event.toolName + " reads the memory files; this one belongs to another extension." }
    }
    if (!walksFiltered && ["grep", "find", "ls"].includes(event.toolName)) {
      return { block: true, reason: "This senpi cannot keep a walk inside MEMORY_DIR, so the reflection child may only read single files." }
    }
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
          const reason =
            op.kind === "move"
              ? (protection("delete", realTarget(resolve(cwd, op.from))) ?? protection("create", target))
              : protection(PATCH_ACTIONS[op.kind], target)
          if (reason !== undefined) return { block: true, reason: "apply_patch refused: " + reason }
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
    if (!policyApplied && [...READING_TOOLS, "edit", "write"].includes(event.toolName)) {
      return { block: true, reason: "This senpi cannot confine file access to MEMORY_DIR, so the reflection child has none." }
    }
    return undefined
  })
  // Last: the parent keeps this run's edits only when the guard is in force.
  if (policyApplied) writeFileSync(ROOTS.loaded, "", { mode: 0o600 })
}
`
