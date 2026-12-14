import { access, mkdir, readFile, unlink, writeFile } from "../fs/resilient"
import { dirname, relative } from "node:path"

import { isMissingFrontmatterError, parseMemoryFile, renderMemoryFile } from "../memfs/frontmatter"
import { contentFrontmatterEntries } from "../memfs/frontmatter-entries"
import { decodeScalarSource } from "../memfs/frontmatter-scalar"
import { describeDescriptionViolation } from "../memfs/frontmatter-validation"
import { MemoryPathError, validateMemoryPath } from "../memfs/paths"
import type { ClaimReceipt } from "../provenance"
import { checkPatchVersions, type MemoryObservedVersions } from "./observed-versions"
import { hasLegacyUserHeader, restampContent } from "./claim-frontmatter"
import {
  applyMemoryPatchHunk,
  MemoryPatchHunkError,
  MemoryPatchParseError,
  parseMemoryPatch,
  type PatchOperation,
} from "./patch-parser"

export { MemoryPatchHunkError, MemoryPatchParseError }

export interface AppliedPatch {
  readonly affectedPaths: string[]
  readonly strippedPaths: string[]
}

export async function applyMemoryPatch(
  root: string,
  input: string,
  claim?: ClaimReceipt,
  versions?: MemoryObservedVersions,
): Promise<AppliedPatch> {
  const operations = parseMemoryPatch(input)
  await checkPatchVersions(root, operations, versions)
  return applyOperations(root, operations, claim)
}

async function applyOperations(
  root: string,
  operations: readonly PatchOperation[],
  claim: ClaimReceipt | undefined,
): Promise<AppliedPatch> {
  const pendingWrites = new Map<string, string>()
  const pendingDeletes = new Set<string>()
  const affectedPaths = new Set<string>()
  // Per file (lead ruling on #10498): the paths whose legacy user header this patch dropped, decided from that file's own
  // content before and after, never from the batch shape.
  const strippedPaths: string[] = []

  const resolvePath = (input: string, fieldName: string): { absolute: string; relative: string } => {
    try {
      const absolute = validateMemoryPath(root, input, { fieldName })
      return { absolute, relative: relative(root, absolute).replace(/\\/g, "/") }
    } catch (error) {
      if (!(error instanceof MemoryPathError)) throw error
      const detail = error.message.replace(/^memory path: /, "")
      throw new Error(`memory apply_patch: ${detail}`)
    }
  }

  const loadCurrent = async (path: { absolute: string; relative: string }): Promise<string> => {
    if (pendingDeletes.has(path.absolute) && !pendingWrites.has(path.absolute)) {
      throw new Error(`memory apply_patch: file not found for update: ${path.relative}`)
    }
    const pending = pendingWrites.get(path.absolute)
    if (pending !== undefined) return pending
    try {
      return (await readUtf8TextStrict(path.absolute)).replace(/\r\n/g, "\n")
    } catch (error) {
      throw new Error(`memory apply_patch: failed to read ${path.relative}: ${errorMessage(error)}`)
    }
  }

  for (const operation of operations) {
    if (operation.kind === "add") {
      const target = resolvePath(operation.targetPath, "Add File path")
      if (pendingWrites.has(target.absolute)) {
        throw new Error(`memory apply_patch: duplicate add/update target in patch: ${target.relative}`)
      }
      if (await exists(target.absolute)) {
        throw new Error(`memory apply_patch: cannot add existing memory file: ${target.relative}`)
      }
      pendingWrites.set(
        target.absolute,
        restampContent(
          undefined,
          normalizeAddedContent(target.relative.slice(0, -3), operation.contentLines.join("\n")),
          claim,
        ),
      )
      pendingDeletes.delete(target.absolute)
      affectedPaths.add(target.relative)
      continue
    }

    if (operation.kind === "delete") {
      const target = resolvePath(operation.targetPath, "Delete File path")
      const parsed = parseForTool(await loadCurrent(target))
      assertEditable(parsed.frontmatter.read_only, target.relative)
      pendingWrites.delete(target.absolute)
      pendingDeletes.add(target.absolute)
      affectedPaths.add(target.relative)
      continue
    }

    const source = resolvePath(operation.sourcePath, "Update File path")
    const target = resolvePath(operation.targetPath, "Move to path")
    const current = await loadCurrent(source)
    const currentParsed = parseForTool(current)
    assertEditable(currentParsed.frontmatter.read_only, source.relative)
    let next = current
    for (const hunk of operation.hunks) next = applyMemoryPatchHunk(next, hunk, source.relative)
    const nextParsed = parseForTool(next)
    if (nextParsed.frontmatter.read_only === "true") {
      throw new Error(`memory apply_patch: ${target.relative} cannot be written with read_only=true`)
    }
    // Only a description this patch actually changed is a new value; an unchanged legacy
    // description stays accepted on this route so a body edit is not blocked by old metadata.
    if (nextParsed.frontmatter.description !== currentParsed.frontmatter.description) {
      assertDescriptionAcceptable(nextParsed.frontmatter.description, target.relative)
    }
    const written = restampContent(current, next, claim)
    if (hasLegacyUserHeader(current) && !hasLegacyUserHeader(written)) strippedPaths.push(source.relative)
    // The destination's content before this move overwrites it: what this patch already wrote there, nothing when an earlier
    // op freed the path (that op handled its own note), else the file on disk read leniently (only its header is looked at).
    const overwritten =
      pendingWrites.get(target.absolute) ??
      (pendingDeletes.has(target.absolute) || !(await exists(target.absolute))
        ? undefined
        : await readFile(target.absolute, "utf8"))
    if (source.absolute !== target.absolute && hasLegacyUserHeader(overwritten)) strippedPaths.push(target.relative)
    pendingWrites.set(target.absolute, written)
    pendingDeletes.delete(target.absolute)
    affectedPaths.add(target.relative)
    if (source.absolute !== target.absolute) {
      pendingWrites.delete(source.absolute)
      pendingDeletes.add(source.absolute)
      affectedPaths.add(source.relative)
    }
  }

  for (const [path, content] of pendingWrites) {
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, Buffer.from(content, "utf8"))
  }
  for (const path of pendingDeletes) {
    if (!pendingWrites.has(path)) {
      if (await exists(path)) await unlink(path)
      else affectedPaths.delete(relative(root, path).replace(/\\/g, "/"))
    }
  }
  return { affectedPaths: [...affectedPaths], strippedPaths }
}

function parseForTool(content: string): ReturnType<typeof parseMemoryFile> {
  try {
    return parseMemoryFile(content)
  } catch (error) {
    if (isMissingFrontmatterError(error)) {
      throw new Error(
        "memory apply_patch: target file is missing required frontmatter; add frontmatter with update_description",
      )
    }
    throw new Error(`memory apply_patch: ${errorMessage(error).replace(/^frontmatter: /, "")}`)
  }
}

function normalizeAddedContent(label: string, rawContent: string): string {
  const explicitDescription = describedEntry(rawContent)
  if (explicitDescription !== undefined && decodeScalarSource(explicitDescription).trim() === "") {
    throw new Error(`memory apply_patch: ${label}: 'description' must not be empty`)
  }
  let parsed: ReturnType<typeof parseMemoryFile>
  try {
    parsed = parseMemoryFile(rawContent)
  } catch {
    return renderMemoryFile({ description: `Memory block ${label}` }, rawContent)
  }
  assertDescriptionAcceptable(parsed.frontmatter.description, label)
  return renderMemoryFile(parsed.frontmatter, parsed.body)
}

function describedEntry(content: string): string | undefined {
  return contentFrontmatterEntries(content)?.find(({ key }) => key === "description")?.value
}

function assertDescriptionAcceptable(description: string, path: string): void {
  const violation = describeDescriptionViolation(description)
  if (violation !== null) throw new Error(`memory apply_patch: ${path}: ${violation}`)
}

function assertEditable(readOnly: string | undefined, path: string): void {
  if (readOnly === "true") throw new Error(`memory apply_patch: ${path} is read_only and cannot be modified`)
}

const utf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })

async function readUtf8TextStrict(path: string): Promise<string> {
  const bytes = await readFile(path)
  const bom =
    bytes[0] === 0xff && bytes[1] === 0xfe ? "UTF-16LE" : bytes[0] === 0xfe && bytes[1] === 0xff ? "UTF-16BE" : null
  if (bom !== null)
    throw new Error(`File is not valid UTF-8 text: ${path}. Detected ${bom} BOM; convert it to UTF-8 and retry.`)
  try {
    return utf8Decoder.decode(bytes)
  } catch {
    throw new Error(`File is not valid UTF-8 text: ${path}. The file contains bytes that cannot be decoded as UTF-8.`)
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
