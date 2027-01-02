import { existsSync } from "../fs/resilient"
import { mkdir, readdir, readFile, realpath, rename, rm, stat, unlink, writeFile } from "../fs/resilient"
import { dirname, isAbsolute, join, relative, sep } from "node:path"
import type { GitCommitAuthor, GitMemoryRepo } from "../git"
import {
  isMissingDescriptionError,
  isMissingFrontmatterError,
  parseMemoryFile,
  renderMemoryFile,
  type ParsedMemoryFile,
} from "../memfs/frontmatter"
import { AGREEMENT_WRITE_REFUSAL, isAgreementFile } from "../memfs/agreement-paths"
import { describeDescriptionViolation } from "../memfs/frontmatter-validation"
import { MemoryPathError, validateMemoryPath, validateRepositoryPath } from "../memfs/paths"
import { MemoryPatchHunkError, MemoryPatchParseError, applyMemoryPatch } from "./patch-apply"
import type { ClaimReceipt } from "../provenance"
import { isLegacyUserHeader, readHeader, stampReceipt } from "./claim-frontmatter"
import { commitMemoryWrite, type MemoryWriteLock, type MemoryWriteNoop, type MemoryWriteStage } from "./commit-write"
import { staleRead, type MemoryObservedVersions } from "./observed-versions"
import { describeRepairs, repairLeakedArguments } from "./leaked-arguments"
import { MemoryStaleReadError, MemoryToolError } from "./tool-errors"

export type MemoryCommand =
  "create" | "str_replace" | "insert" | "delete" | "rename" | "update_description" | "apply_patch"

export interface MemoryToolProvenance {
  readonly sessionId: string
  readonly userTurns: number
  /** Verified by the harness against the session's user messages before the write; never model-supplied. */
  readonly claim?: ClaimReceipt
}

export interface MemoryToolParams {
  command: MemoryCommand
  reason: string
  author: GitCommitAuthor
  provenance?: MemoryToolProvenance
  file_path?: string
  old_path?: string
  new_path?: string
  old_string?: string
  new_string?: string
  insert_line?: number
  insert_text?: string
  description?: string
  file_text?: string
  input?: string
}

/** Post-commit metadata carried to the notice channel (plan IC-4); subject is the message's first line. */
export interface MemoryToolCommit {
  readonly sha: string
  readonly subject: string
  readonly affectedPaths: readonly string[]
}

export interface MemoryToolResult {
  message: string
  readonly commit?: MemoryToolCommit
}

export type MemoryToolLock = MemoryWriteLock

export interface RunMemoryToolOptions {
  readonly expectedVersions?: MemoryObservedVersions
  /** Read-time canonical path for each observed lexical alias. */
  readonly observedAliases?: ReadonlyMap<string, string>
  repo: GitMemoryRepo
  lock: MemoryToolLock
  params: MemoryToolParams
  onStage?: (stage: MemoryWriteStage) => void
}

type AppliedCommand = { affectedPaths: string[]; strippedPaths?: string[] }

export async function runMemoryTool(options: RunMemoryToolOptions): Promise<MemoryToolResult> {
  const { repo, lock } = options
  const { params, repairs } = repairLeakedArguments(options.params)
  try {
    const reason = required(params.reason, "reason").trim()
    const result = await commitMemoryWrite({
      repo,
      lock,
      reason,
      author: params.author,
      ...(params.provenance === undefined ? {} : { provenance: params.provenance }),
      successLabel: `Memory ${params.command}`,
      noChangesMessage: `memory: ${params.command} made no changes`,
      ...(options.onStage === undefined ? {} : { onStage: options.onStage }),
      apply: async () => applyCommand(options, params),
    })
    return {
      message: `${result.message}${describeRepairs(repairs)}`,
      ...("noop" in result
        ? {}
        : { commit: { sha: result.sha, subject: result.subject, affectedPaths: result.affectedPaths } }),
    }
  } catch (error) {
    if (error instanceof MemoryPatchParseError || error instanceof MemoryPatchHunkError) {
      throw toolError(error.message)
    }
    if (error instanceof MemoryToolError) throw error
    throw toolError(errorMessage(error), error)
  }
}

async function applyCommand(
  { repo: { dir: root }, expectedVersions: versions, observedAliases }: RunMemoryToolOptions,
  params: MemoryToolParams,
): Promise<AppliedCommand | MemoryWriteNoop> {
  switch (params.command) {
    case "create":
      return create(root, params)
    case "str_replace":
      return strReplace(root, params, versions)
    case "insert":
      return insert(root, params, versions)
    case "delete":
      return remove(root, params, { versions, observedAliases })
    case "rename":
      return move(root, params, versions)
    case "update_description":
      return updateDescription(root, params, versions)
    case "apply_patch": {
      const input = required(params.input, "input", "apply_patch")
      return applyMemoryPatch(root, input, params.provenance?.claim, versions)
    }
  }
}

async function create(root: string, params: MemoryToolParams): Promise<AppliedCommand> {
  const source = required(params.file_path, "file_path", "create")
  const description = acceptableDescription(params.description, "create")
  const path = validateMemoryPath(root, source, { fieldName: "file_path" })
  if (existsSync(path)) throw toolError(`create: block already exists at ${source}`)
  await mkdir(dirname(path), { recursive: true })
  await writeFile(
    path,
    renderMemoryFile(
      stampReceipt(undefined, { description }, params.file_text ?? "", params.provenance?.claim),
      params.file_text ?? "",
    ),
    "utf8",
  )
  return affected(root, path)
}

async function strReplace(
  root: string,
  params: MemoryToolParams,
  versions?: MemoryObservedVersions,
): Promise<AppliedCommand> {
  const source = required(params.file_path, "file_path", "str_replace")
  const oldString = required(params.old_string, "old_string", "str_replace")
  const newString = required(params.new_string, "new_string", "str_replace")
  const path = validateMemoryPath(root, source, { fieldName: "file_path" })
  const file = await loadEditable(path, source, versions)
  const index = file.body.indexOf(oldString)
  if (index < 0) throw toolError("str_replace: old_string was not found in the target memory block")
  const body = file.body.slice(0, index) + newString + file.body.slice(index + oldString.length)
  await writeFile(
    path,
    renderMemoryFile(stampReceipt(file, file.frontmatter, body, params.provenance?.claim), body),
    "utf8",
  )
  return affected(root, path, file)
}

async function insert(
  root: string,
  params: MemoryToolParams,
  versions?: MemoryObservedVersions,
): Promise<AppliedCommand | MemoryWriteNoop> {
  const source = required(params.file_path, "file_path", "insert")
  const text = required(params.insert_text, "insert_text", "insert")
  if (typeof params.insert_line !== "number" || Number.isNaN(params.insert_line)) {
    throw toolError("insert: 'insert_line' must be a number")
  }
  const path = validateMemoryPath(root, source, { fieldName: "file_path" })
  const conflict = await staleRead(path, versions)
  const file = await loadEditable(path, source).catch((error: unknown) => {
    throw conflict ?? error
  })
  if (`\n${file.body}\n`.includes(`\n${text}\n`)) {
    return { noop: true, message: `Memory insert: identical block already present in ${source}; nothing committed.` }
  }
  if (conflict) throw conflict
  const lines = file.body.length > 0 ? file.body.split("\n") : []
  const line = Math.max(1, Math.floor(params.insert_line))
  lines.splice(Math.min(line - 1, lines.length), 0, ...text.split("\n"))
  await writeFile(
    path,
    renderMemoryFile(
      stampReceipt(file, file.frontmatter, lines.join("\n"), params.provenance?.claim),
      lines.join("\n"),
    ),
    "utf8",
  )
  return affected(root, path, file)
}

async function remove(
  root: string,
  params: MemoryToolParams,
  {
    versions,
    observedAliases,
  }: {
    readonly versions: MemoryObservedVersions | undefined
    readonly observedAliases: ReadonlyMap<string, string> | undefined
  },
): Promise<AppliedCommand> {
  const source = required(params.file_path, "file_path", "delete")
  const repositoryPath = validateRepositoryPath(root, source, "file_path")
  if (existsSync(repositoryPath) && (await stat(repositoryPath)).isDirectory()) {
    const entries = await collectDeleteEntries(repositoryPath)
    const affectedPaths = entries.map(({ path }) => relativePath(root, path))
    if (affectedPaths.some(isAgreementFile)) throw new MemoryToolError(AGREEMENT_WRITE_REFUSAL)
    if (versions?.size) {
      const scopes = new Set([repositoryPath, await realpath(repositoryPath)])
      const regularFiles = new Set(entries.filter((entry) => entry.isFile).map((entry) => entry.path))
      for (const [path, expected] of versions) {
        for (const directory of scopes) {
          const within = relative(directory, path)
          if (within === ".." || within.startsWith(`..${sep}`) || isAbsolute(within)) continue
          const canonical = observedAliases?.get(path)
          // Walk membership proves regular files; aliases must still resolve to their read-time target.
          const matches =
            canonical === undefined
              ? regularFiles.has(join(repositoryPath, within))
              : await matchesAlias(root, path, canonical)
          if (!matches) {
            throw new MemoryStaleReadError(path, expected, null)
          }
          const conflict = await staleRead(path, versions)
          if (conflict) throw conflict
          break
        }
      }
    }
    for (const { path, isFile } of entries) {
      if (isFile && path.endsWith(".md")) await loadEditable(path, relativePath(root, path))
    }
    await rm(repositoryPath, { recursive: true, force: false })
    return { affectedPaths }
  }
  const path = validateMemoryPath(root, source, { fieldName: "file_path" })
  await loadEditable(path, source, versions)
  await unlink(path)
  return affected(root, path)
}

async function matchesAlias(root: string, path: string, canonical: string): Promise<boolean> {
  try {
    if (validateRepositoryPath(root, `memory/${relativePath(root, path)}`) !== path) return false
  } catch (error) {
    if (error instanceof MemoryPathError) return false
    throw error
  }
  return (
    (await realpath(path).catch(() => undefined)) === canonical &&
    (await stat(canonical).catch(() => undefined))?.isFile() === true
  )
}

async function move(
  root: string,
  params: MemoryToolParams,
  versions?: MemoryObservedVersions,
): Promise<AppliedCommand> {
  const oldSource = required(params.old_path, "old_path", "rename")
  const newSource = required(params.new_path, "new_path", "rename")
  const oldPath = validateMemoryPath(root, oldSource, { fieldName: "old_path" })
  const newPath = validateMemoryPath(root, newSource, { fieldName: "new_path" })
  if (existsSync(newPath)) throw toolError(`rename: destination already exists at ${newSource}`)
  const loaded = await loadEditable(oldPath, oldSource, versions)
  await mkdir(dirname(newPath), { recursive: true })
  await rename(oldPath, newPath)
  if (isLegacyUserHeader(readHeader(loaded.frontmatter)))
    await writeFile(
      newPath,
      renderMemoryFile(stampReceipt(loaded, loaded.frontmatter, loaded.body, undefined), loaded.body),
      "utf8",
    )
  return {
    affectedPaths: [relativePath(root, oldPath), relativePath(root, newPath)],
    ...(isLegacyUserHeader(readHeader(loaded.frontmatter)) ? { strippedPaths: [relativePath(root, oldPath)] } : {}),
  }
}

async function updateDescription(
  root: string,
  params: MemoryToolParams,
  versions?: MemoryObservedVersions,
): Promise<AppliedCommand> {
  const source = required(params.file_path, "file_path", "update_description")
  const description = acceptableDescription(params.description, "update_description")
  const path = validateMemoryPath(root, source, { fieldName: "file_path" })
  const conflict = await staleRead(path, versions)
  if (conflict) throw conflict
  const content = await readUtf8(path, source)
  let parsed: ParsedMemoryFile | undefined
  try {
    parsed = parseMemoryFile(content)
  } catch (error) {
    if (isMissingFrontmatterError(error)) {
      // A header buried under leading blank lines is not "no frontmatter": adding
      // another header in front would strand the real one as body text, so refuse
      // and say what to fix instead of treating the whole file as the body. A note
      // that starts directly with a --- line (an unclosed rule, not a buried header)
      // is still frontmatter-less, so it keeps the add-a-header path below.
      const stripped = content.replace(/^\s+/, "")
      if (stripped !== content && /^---(\r?\n|$)/.test(stripped)) {
        throw toolError(
          `${source} has blank lines before a --- line, so a frontmatter header below them is not at the top of the file and cannot be trusted. Remove the leading blank lines so the file starts with --- (or, if that --- line is body text, move it below a real frontmatter header), then retry update_description`,
        )
      }
    } else if (isMissingDescriptionError(error)) {
      // The opening --- block may be body text, not frontmatter: a note whose body
      // starts with a --- rule, then text, then --- parses exactly this way.
      throw toolError(
        `${errorMessage(error)} (suggestion: if this note has no frontmatter, its opening --- line is body text, such as a horizontal rule, that was read as a header. Move that opening --- line below a real frontmatter header, then retry update_description)`,
        error,
      )
    } else {
      throw error
    }
  }
  if (parsed === undefined) {
    // A frontmatter-less note has no read_only key to protect, and the whole file is the body:
    // this is the one edit allowed to add the missing block, rendered like a create.
    await writeFile(
      path,
      renderMemoryFile(stampReceipt(undefined, { description }, content, params.provenance?.claim), content),
      "utf8",
    )
    return affected(root, path)
  }
  if (parsed.frontmatter.read_only === "true") {
    throw toolError(`${source} is read_only and cannot be modified`)
  }
  await writeFile(
    path,
    renderMemoryFile(
      stampReceipt(parsed, { ...parsed.frontmatter, description }, parsed.body, params.provenance?.claim),
      parsed.body,
    ),
    "utf8",
  )
  return affected(root, path, parsed)
}

function acceptableDescription(value: string | undefined, command: MemoryCommand): string {
  const description = required(value, "description", command).replace(/\r?\n/g, " ").trim()
  const violation = describeDescriptionViolation(description)
  if (violation !== null) throw toolError(`${command}: ${violation}`)
  return description
}

async function loadEditable(
  path: string,
  source: string,
  versions?: MemoryObservedVersions,
): Promise<ParsedMemoryFile> {
  const conflict = await staleRead(path, versions)
  if (conflict) throw conflict
  const content = await readUtf8(path, source)
  let parsed: ParsedMemoryFile
  try {
    parsed = parseMemoryFile(content)
  } catch (error) {
    if (isMissingFrontmatterError(error)) {
      throw toolError(
        "frontmatter: target file is missing required frontmatter; add frontmatter with update_description",
      )
    }
    throw error
  }
  if (parsed.frontmatter.read_only === "true") {
    throw toolError(`${source} is read_only and cannot be modified`)
  }
  return parsed
}

async function readUtf8(path: string, source: string): Promise<string> {
  let bytes: Buffer
  try {
    bytes = await readFile(path)
  } catch (error) {
    throw toolError(`failed to read ${source}: ${errorMessage(error)}`, error)
  }
  if ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff)) {
    throw toolError(`${source} is UTF-16 encoded; convert it to UTF-8 before using the memory tool`)
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes)
  } catch (error) {
    throw toolError(`${source} is not valid UTF-8; convert it to UTF-8 before using the memory tool`, error)
  }
}

type DeleteEntry = { readonly path: string; readonly isFile: boolean }

async function collectDeleteEntries(directory: string): Promise<DeleteEntry[]> {
  const entries: DeleteEntry[] = []
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) entries.push(...(await collectDeleteEntries(path)))
    else if (entry.isFile() || entry.isSymbolicLink()) entries.push({ path, isFile: entry.isFile() })
  }
  return entries
}

// `prior` is the note before an edit; every edit drops a legacy user header (stampReceipt), so it is reported here.
function affected(root: string, path: string, prior?: ParsedMemoryFile): AppliedCommand {
  const relative = relativePath(root, path)
  return isLegacyUserHeader(prior === undefined ? undefined : readHeader(prior.frontmatter))
    ? { affectedPaths: [relative], strippedPaths: [relative] }
    : { affectedPaths: [relative] }
}

function relativePath(root: string, path: string): string {
  return relative(root, path).replace(/\\/g, "/")
}

function required(value: string | undefined, field: string, command?: MemoryCommand): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw toolError(`${command ? `${command}: ` : ""}'${field}' must be a non-empty string`)
  }
  return value
}

function toolError(message: string, cause?: unknown): MemoryToolError {
  return new MemoryToolError(message, cause === undefined ? undefined : { cause })
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
