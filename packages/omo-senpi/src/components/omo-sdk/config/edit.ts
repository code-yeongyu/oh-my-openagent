import { createHash } from "node:crypto"
import { dirname } from "node:path"

import {
  loadOmoConfig,
  type OmoConfigDiagnostic,
  type OmoConfigWriteFileSystem,
  OmoConfigWriteError,
  updateOmoConfig,
} from "@oh-my-opencode/omo-config-core"
import { parseJsoncSafe } from "@oh-my-opencode/utils"
import { ok, type OmoResult, refused } from "../result"
import type { ConfigContext } from "."
import { type AllowedPath, allowedPath, pathNotAllowed, segmentsOf, shapedValue } from "./allowlist"
import { ENGINE_DEFAULTS, type EngineDefaultKey, isChain, isEngineSettingValue, isRecord, valueAt } from "./engine"
import { newReceiptId, writeEditRecord } from "./edit-record"
import { crossesSymlink, type EditFile, type EditTarget, editTarget, isEditFile, underTargetLock } from "./edit-target"
import type { ConfigFiles } from "./files"
import { checkPolicy, overlayFileSystem } from "./policy"
import type { PolicyFinding, PolicyRule } from "./policy-rules"
import { byKind } from "./status"

export type { EditFile } from "./edit-target"

export type EditOptions = {
  readonly file: EditFile
  /** Allowlisted paths: `categories.<name>.<key>` / `agents.<name>.<key>` for an omo file, `engine:<key>` for an engine file. */
  readonly edits: readonly { readonly path: string; readonly value: unknown }[]
  /** Block rules the caller has confirmed with the user; any other block finding refuses the edit. */
  readonly acknowledge?: readonly PolicyRule[]
}

/** What an edit did, by digest and allowlisted path; it names no file path. Pass it back to `config.revert`. */
export type EditReceipt = {
  readonly id: string
  readonly file: EditFile
  readonly before_sha256: string
  readonly after_sha256: string
  readonly changed_paths: readonly string[]
  readonly findings: readonly PolicyFinding[]
  /** Whether the edit created the file; a revert then removes it. */
  readonly created: boolean
}

export type EditResult = { readonly receipt: EditReceipt }

type ParsedEdit = { readonly allowed: AllowedPath; readonly value: unknown }

type Plan = {
  readonly before: Buffer
  readonly existed: boolean
  readonly mode: number | undefined
  readonly after: string
  readonly changedPaths: readonly string[]
  readonly findings: readonly PolicyFinding[]
}

export const sha256 = (bytes: string | Uint8Array): string => createHash("sha256").update(bytes).digest("hex")

export const notEditableHere = <T>(): OmoResult<T> =>
  refused(
    "not_editable_here",
    "the SDK does not edit that configuration file here",
    "edit omo_user, omo_project, engine_global or engine_project; under a desktop launch, change the engine's settings in the desktop app",
  )

export const symlinkRefused = <T>(): OmoResult<T> =>
  refused(
    "symlink_refused",
    "the configuration file or a directory above it is a symlink",
    "replace the symlink with the real file, or edit the file it points to by hand",
  )

/** Whether this launch's global engine file is the desktop app's: a desktop launch pins the agent dir to its own. */
export const isDesktopStore = (context: ConfigContext, file: EditFile): boolean =>
  file === "engine_global" && context.desktopLaunch()

class ConfigChangedDuringEdit extends Error {
  override readonly name = "ConfigChangedDuringEdit"
}

function parseEdits(file: EditFile, edits: unknown): OmoResult<readonly ParsedEdit[]> {
  if (!Array.isArray(edits)) return pathNotAllowed()
  const engineFile = file === "engine_global" || file === "engine_project"
  const parsed: ParsedEdit[] = []
  for (const edit of edits as readonly unknown[]) {
    const allowed = isRecord(edit) ? allowedPath(edit["path"]) : undefined
    if (allowed === undefined || (allowed.kind !== "routing") !== engineFile) return pathNotAllowed()
    const value = (edit as Record<string, unknown>)["value"]
    if (shapedValue(allowed, value) === undefined)
      return refused(
        "invalid_value",
        "the value does not have the shape its key takes",
        "pass a model id, a list of model ids, a reasoning token, or a value of the engine setting's type",
        { path: allowed.path },
      )
    parsed.push({ allowed, value })
  }
  return ok(parsed)
}

/** The writer calls `updateOmoConfig` makes that this SDK never uses: it copies, overwrites and lists nothing. */
const unusedWriterCall = (): never => {
  throw new Error("the config writer made a call the SDK's edit does not use")
}

const isSymlinkIn = (files: ConfigFiles) => (path: string) => ({
  isSymbolicLink: () => files.entry(path)?.kind === "symlink",
})

/** The writer `updateOmoConfig` itself, run against memory: it reads the planned bytes and keeps what it writes. */
function editedInMemory(
  files: ConfigFiles,
  target: EditTarget,
  beforeText: string | undefined,
  edits: readonly ParsedEdit[],
): string {
  const written = new Map<string, string>()
  const fileSystem: OmoConfigWriteFileSystem = {
    copyFileSync: unusedWriterCall,
    writeFileSync: unusedWriterCall,
    readdirSync: unusedWriterCall,
    existsSync: (path) =>
      written.has(path) || (path === target.path ? beforeText !== undefined : files.existsSync(path)),
    lstatSync: (path) =>
      path === target.path || written.has(path) ? { isSymbolicLink: () => false } : isSymlinkIn(files)(path),
    readFileSync: (path, encoding) =>
      written.get(path) ??
      (path === target.path && beforeText !== undefined ? beforeText : files.readFileSync(path, encoding)),
    mkdirSync: () => undefined,
    writeFileExclusiveSync: (path, content) => {
      if (written.has(path)) throw Object.assign(new Error("exists"), { code: "EEXIST" })
      written.set(path, content)
    },
    renameSync: (from, to) => {
      written.set(to, written.get(from) ?? "")
      written.delete(from)
    },
    unlinkSync: (path) => {
      written.delete(path)
    },
  }
  updateOmoConfig({
    scope: target.scope,
    targetPath: target.path,
    edits: edits.map(({ allowed, value }) => ({ path: segmentsOf(allowed), value })),
    fileSystem,
  })
  return written.get(target.path) ?? ""
}

type Diagnostic = { readonly kind: OmoConfigDiagnostic["kind"] }

function engineDiagnostics(document: Record<string, unknown>): readonly Diagnostic[] {
  const mistyped = (Object.keys(ENGINE_DEFAULTS) as EngineDefaultKey[]).filter((key) => {
    const value = valueAt(document, key.split("."))
    return value !== undefined && !isEngineSettingValue(key, value)
  })
  const chains = valueAt(document, ["retry", "fallbackChains"])
  const badChains = chains !== undefined && !(isRecord(chains) && Object.values(chains).every(isChain))
  return [...mistyped, ...(badChains ? ["retry.fallbackChains"] : [])].map(() => ({ kind: "invalid-value" as const }))
}

/** An omo file is loaded as the loader would load it with the edited bytes in place; only its own diagnostics count. */
function diagnosticsOf(context: ConfigContext, target: EditTarget, content: string): readonly Diagnostic[] {
  const parsed = parseJsoncSafe<unknown>(content)
  if (parsed.errors.length > 0) return [{ kind: "parse" }]
  if (target.engine) return isRecord(parsed.data) ? engineDiagnostics(parsed.data) : [{ kind: "validation" }]
  const loaded = loadOmoConfig({
    cwd: context.cwd,
    env: context.env,
    harness: "senpi",
    fileSystem: overlayFileSystem(new Map([[target.path, content]]), context.files),
  })
  return loaded.diagnostics.filter((diagnostic) => diagnostic.path === target.path)
}

/**
 * The diagnostics the edit adds: a kind counts only by how many more of it the edited file has than the file as it was,
 * so an unrelated problem already in the file does not refuse an edit that leaves it as it was.
 */
export function addedDiagnostics(before: readonly Diagnostic[], after: readonly Diagnostic[]): readonly Diagnostic[] {
  const remaining = new Map<Diagnostic["kind"], number>()
  for (const { kind } of before) remaining.set(kind, (remaining.get(kind) ?? 0) + 1)
  return after.filter(({ kind }) => {
    const left = remaining.get(kind) ?? 0
    if (left === 0) return true
    remaining.set(kind, left - 1)
    return false
  })
}

const invalidConfig = <T>(diagnostics: readonly Diagnostic[]): OmoResult<T> =>
  refused(
    "invalid_config",
    "the file would not load as the edit leaves it",
    "run the configuration check to read the file's problems, fix them by hand, then edit again",
    { diagnostics: byKind(diagnostics) },
  )

function changedPaths(before: string, after: string, edits: readonly ParsedEdit[]): readonly string[] {
  const parse = (content: string): unknown => parseJsoncSafe<unknown>(content).data
  const [beforeDoc, afterDoc] = [parse(before), parse(after)]
  const changed = edits
    .filter(({ allowed }) => {
      const segments = segmentsOf(allowed)
      return JSON.stringify(valueAt(beforeDoc, segments)) !== JSON.stringify(valueAt(afterDoc, segments))
    })
    .map(({ allowed }) => allowed.path)
  return [...new Set(changed)]
}

/** Steps 1 to 3: read and digest the file, compute and validate the edited file, check policy. Writes nothing. */
function planEdit(
  context: ConfigContext,
  target: EditTarget,
  edits: readonly ParsedEdit[],
  acknowledge: readonly unknown[],
): OmoResult<Plan> {
  const entry = context.files.entry(target.path)
  const existed = entry !== undefined
  const before = existed ? Buffer.from(context.files.readBytes(target.path)) : Buffer.alloc(0)
  const beforeText = existed ? before.toString("utf-8") : undefined
  if (beforeText !== undefined && !Buffer.from(beforeText, "utf-8").equals(before))
    return invalidConfig([{ kind: "parse" }])
  let after: string
  try {
    after = editedInMemory(context.files, target, beforeText, edits)
  } catch (error) {
    if (error instanceof OmoConfigWriteError && error.operation === "parse") return invalidConfig([{ kind: "parse" }])
    throw error
  }
  const diagnostics = addedDiagnostics(
    beforeText === undefined ? [] : diagnosticsOf(context, target, beforeText),
    diagnosticsOf(context, target, after),
  )
  if (diagnostics.length > 0) return invalidConfig(diagnostics)
  if (after === beforeText)
    return refused("unchanged", "the file already holds these values", "nothing to do; no backup or record was written")
  const check = checkPolicy(context, {
    edits: edits.map(({ allowed, value }) => ({ path: allowed.path, value, scope: target.scope })),
  })
  if (check.kind === "error") return check
  const blocked = check.value.findings.filter(
    (finding) => finding.severity === "block" && !acknowledge.includes(finding.rule),
  )
  if (blocked.length > 0)
    return refused(
      "policy_blocked",
      "the configuration check blocks this edit",
      "ask the user; pass the confirmed rules in acknowledge, or change the edit",
      { findings: blocked.map(({ rule, severity, path }) => ({ rule, severity, path })) },
    )
  return ok({
    before,
    existed,
    mode: entry?.mode,
    after,
    changedPaths: changedPaths(beforeText ?? "", after, edits),
    findings: check.value.findings,
  })
}

/** The real file system for `updateOmoConfig`, with synced writes and renames, and a read that must match the plan. */
function durableFileSystem(files: ConfigFiles, target: EditTarget, plan: Plan): OmoConfigWriteFileSystem {
  const expected = plan.existed ? plan.before.toString("utf-8") : undefined
  return {
    copyFileSync: unusedWriterCall,
    writeFileSync: unusedWriterCall,
    readdirSync: unusedWriterCall,
    existsSync: files.existsSync,
    lstatSync: isSymlinkIn(files),
    mkdirSync: (path) => {
      files.makeDirectory(path)
      return undefined
    },
    readFileSync: (path, encoding) => {
      const content = files.readFileSync(path, encoding)
      if (path === target.path && content !== expected) throw new ConfigChangedDuringEdit()
      return content
    },
    writeFileExclusiveSync: (path, content) => files.createDurably(path, content, plan.mode),
    renameSync: (from, to) => {
      files.rename(from, to)
      files.syncDirectory(dirname(to))
    },
    unlinkSync: (path) => files.remove(path),
  }
}

function writeEdit(
  context: ConfigContext,
  target: EditTarget,
  edits: readonly ParsedEdit[],
  plan: Plan,
): OmoResult<EditResult> {
  const result = updateOmoConfig({
    scope: target.scope,
    targetPath: target.path,
    edits: edits.map(({ allowed, value }) => ({ path: segmentsOf(allowed), value })),
    fileSystem: durableFileSystem(context.files, target, plan),
  })
  if ((result.backupPath !== undefined) !== plan.existed) throw new ConfigChangedDuringEdit()
  const written = context.files.entry(target.path)
  if (written === undefined) throw new ConfigChangedDuringEdit()
  const afterSha = sha256(context.files.readBytes(target.path))
  if (afterSha !== sha256(plan.after)) throw new ConfigChangedDuringEdit()
  const receipt: EditReceipt = {
    id: newReceiptId(),
    file: target.file,
    before_sha256: sha256(plan.before),
    after_sha256: afterSha,
    changed_paths: plan.changedPaths,
    findings: plan.findings,
    created: !plan.existed,
  }
  writeEditRecord(context, {
    id: receipt.id,
    file: target.file,
    target: target.path,
    root: target.root,
    backup: result.backupPath ?? null,
    before_sha256: receipt.before_sha256,
    after_sha256: receipt.after_sha256,
    existed: plan.existed,
    changed_paths: receipt.changed_paths,
    dev: written.dev,
    ino: written.ino,
    created_at: new Date().toISOString(),
  })
  return ok({ receipt })
}

export async function editConfig(context: ConfigContext, options: EditOptions): Promise<OmoResult<EditResult>> {
  const { file } = options
  if (!isEditFile(file) || isDesktopStore(context, file)) return notEditableHere()
  const parsed = parseEdits(file, options.edits)
  if (parsed.kind === "error") return parsed
  const edits = parsed.value
  const acknowledge: readonly unknown[] = Array.isArray(options.acknowledge) ? options.acknowledge : []
  const target = editTarget(context, file)
  if (crossesSymlink(context.files, target.path, target.root)) return symlinkRefused()
  const first = planEdit(context, target, edits, acknowledge)
  if (first.kind === "error") return first
  return underTargetLock(context.files, target, () => {
    const plan = planEdit(context, target, edits, acknowledge)
    return plan.kind === "error" ? plan : writeEdit(context, target, edits, plan.value)
  })
}
