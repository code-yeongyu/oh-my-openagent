import { lstatSync, realpathSync, statSync } from "node:fs"
import { basename, dirname, join, posix, win32 } from "node:path"

const DELETED_SUFFIX = " (deleted)"
const PRUNE_ENTRY_PATTERN = /^\.prune-(.+)-(\d+)$/
const EMPTY_SET: ReadonlySet<string> = new Set<string>()

export type RunningProcess = { readonly pid?: number; readonly command: string; readonly exe?: string }
export type RunningProcessInput = string | RunningProcess
export type FolderIdentity = { readonly dev: bigint; readonly ino: bigint }
export type RootIdentity = {
  readonly realRoot: string
  readonly normRealRoot: string
  readonly folderId: FolderIdentity | undefined
}
export type TargetFolder = {
  readonly entryPath: string
  readonly normEntryPath: string
  readonly normRealDir: string | undefined
  readonly normPruningPath?: string
  readonly folderId: FolderIdentity | undefined
}
export type TargetInspectResult =
  { readonly kind: "ok"; readonly target: TargetFolder } | { readonly kind: "missing" } | { readonly kind: "unknown" }
export type ProcessSnapshot = {
  readonly candidates: readonly { readonly normPath: string; readonly ancestorIds: ReadonlySet<string> }[]
}

export const parsePruneVersion = (entry: string): string | undefined => PRUNE_ENTRY_PATTERN.exec(entry)?.[1]

export const foldCase = (value: string, platform: NodeJS.Platform): string =>
  platform === "win32" || platform === "darwin" ? value.toLowerCase() : value

export function normalizeComparisonPath(rawPath: string, platform: NodeJS.Platform): string {
  const stripped = stripDeletedSuffix(rawPath)
  if (platform === "win32") {
    let cleaned = stripped
    if (/^\\\\\?\\UNC\\/i.test(cleaned)) cleaned = `\\\\${cleaned.slice(8)}`
    else if (/^\\\\\?\\[A-Za-z]:[\\/]/.test(cleaned)) cleaned = cleaned.slice(4)
    return trimTrailingSeparator(win32.normalize(cleaned.replaceAll("/", "\\")), "\\", true).toLowerCase()
  }
  const trimmed = trimTrailingSeparator(posix.normalize(stripped), "/", false)
  if (platform !== "darwin") return trimmed
  const folded = trimmed.toLowerCase()
  for (const alias of ["/tmp", "/var", "/etc"]) {
    if (folded === alias || folded.startsWith(`${alias}/`)) return `/private${folded}`
  }
  return folded
}

export function resolveRootIdentity(root: string, platform: NodeJS.Platform): RootIdentity | undefined {
  try {
    const realRoot = realpathSync(root)
    return {
      realRoot,
      normRealRoot: normalizeComparisonPath(realRoot, platform),
      folderId: readFolderIdentityOrThrow(realRoot),
    }
  } catch {
    return undefined
  }
}

export function inspectTargetFolder(
  realRoot: string,
  entryName: string,
  platform: NodeJS.Platform,
): TargetInspectResult {
  const entryPath = join(realRoot, entryName)
  const normEntryPath = normalizeComparisonPath(entryPath, platform)
  let isSymlink = false
  try {
    isSymlink = lstatSync(entryPath).isSymbolicLink()
  } catch (error) {
    return errorCode(error) === "ENOENT" ? { kind: "missing" } : { kind: "unknown" }
  }
  try {
    const realDir = realpathSync(entryPath)
    return {
      kind: "ok",
      target: {
        entryPath,
        normEntryPath,
        normRealDir: normalizeComparisonPath(realDir, platform),
        folderId: readFolderIdentityOrThrow(realDir),
      },
    }
  } catch (error) {
    const code = errorCode(error)
    if (isSymlink && code === "ENOENT") {
      return { kind: "ok", target: { entryPath, normEntryPath, normRealDir: undefined, folderId: undefined } }
    }
    return !isSymlink && code === "ENOENT" ? { kind: "missing" } : { kind: "unknown" }
  }
}

export function createProcessSnapshot(
  entries: readonly RunningProcessInput[],
  platform: NodeJS.Platform,
  targetHints?: readonly string[],
): ProcessSnapshot {
  // The paths are this host's own whatever policy `platform` selects; only a Windows spelling is foreign to a POSIX host.
  const canProbeFs = (platform === "win32") === (process.platform === "win32")
  const pathCache = new Map<string, string>()
  const statCache = new Map<string, FolderIdentity | null>()
  const seenPaths = new Set<string>()
  const foldedHints = targetHints?.map((hint) => foldCase(hint, platform))
  const candidates: { readonly normPath: string; readonly ancestorIds: ReadonlySet<string> }[] = []

  const addPath = (rawPath: string, alreadyCanonical: boolean): void => {
    const cleaned = stripDeletedSuffix(rawPath)
    if (seenPaths.has(cleaned)) return
    seenPaths.add(cleaned)
    const resolved = canProbeFs && !alreadyCanonical ? resolveExistingOrAncestor(cleaned, pathCache) : cleaned
    candidates.push({
      normPath: normalizeComparisonPath(resolved, platform),
      ancestorIds: canProbeFs ? collectAncestorIds(resolved, statCache) : EMPTY_SET,
    })
  }

  for (const item of entries) {
    const command = typeof item === "string" ? item : item.command
    const exe = typeof item === "string" ? undefined : item.exe
    const hasExe = typeof exe === "string" && exe.trim().length > 0
    if (hasExe) addPath(exe.trim(), process.platform === "linux")
    for (const extracted of extractCommandPaths(command, platform, hasExe, foldedHints)) addPath(extracted, false)
  }
  return { candidates }
}

export function isTargetInUse(
  snapshot: ProcessSnapshot,
  root: RootIdentity,
  target: TargetFolder,
  version: string | undefined,
  platform: NodeJS.Platform,
): boolean {
  const pathSep = platform === "win32" ? "\\" : "/"
  const targetIdKey = target.folderId !== undefined ? idKey(target.folderId) : undefined
  const normVersion = version !== undefined ? foldCase(version, platform) : undefined

  for (const candidate of snapshot.candidates) {
    if (targetIdKey !== undefined && candidate.ancestorIds.has(targetIdKey)) return true
    if (target.normRealDir !== undefined && isInsideDir(candidate.normPath, target.normRealDir, pathSep)) return true
    if (isInsideDir(candidate.normPath, target.normEntryPath, pathSep)) return true
    if (target.normPruningPath !== undefined && isInsideDir(candidate.normPath, target.normPruningPath, pathSep))
      return true
    if (normVersion !== undefined && isInsideDir(candidate.normPath, root.normRealRoot, pathSep)) {
      const firstSeg = candidate.normPath.slice(root.normRealRoot.length + pathSep.length).split(pathSep)[0] ?? ""
      if (firstSeg === normVersion || parsePruneVersion(firstSeg) === normVersion) return true
    }
  }
  return false
}

const stripDeletedSuffix = (value: string): string =>
  value.endsWith(DELETED_SUFFIX) ? value.slice(0, -DELETED_SUFFIX.length) : value

function trimTrailingSeparator(value: string, pathSep: string, isWin: boolean): string {
  let end = value.length
  while (end > 1 && value[end - 1] === pathSep && !(isWin && end === 3 && value[1] === ":")) end -= 1
  return value.slice(0, end)
}

const isInsideDir = (candidate: string, directory: string, pathSep: string): boolean =>
  directory.length > 0 && candidate.startsWith(directory.endsWith(pathSep) ? directory : `${directory}${pathSep}`)

const idKey = (id: FolderIdentity): string => `${id.dev.toString()}:${id.ino.toString()}`

function readFolderIdentityOrThrow(filePath: string): FolderIdentity | undefined {
  const st = statSync(filePath, { bigint: true })
  return st.ino === 0n ? undefined : { dev: st.dev, ino: st.ino }
}

function collectAncestorIds(resolvedPath: string, statCache: Map<string, FolderIdentity | null>): ReadonlySet<string> {
  const ids = new Set<string>()
  for (let cur = dirname(resolvedPath); cur.length > 0; cur = dirname(cur)) {
    let id = statCache.get(cur)
    if (id === undefined) {
      try {
        id = readFolderIdentityOrThrow(cur) ?? null
      } catch {
        id = null
      }
      statCache.set(cur, id)
    }
    if (id !== null) ids.add(idKey(id))
    if (dirname(cur) === cur) break
  }
  return ids
}

function resolveExistingOrAncestor(rawPath: string, cache: Map<string, string>): string {
  const cached = cache.get(rawPath)
  if (cached !== undefined) return cached
  const suffix: string[] = []
  let probe = rawPath
  let resolved = rawPath
  while (true) {
    const hit = cache.get(probe)
    if (hit !== undefined) {
      resolved = hit
      break
    }
    try {
      resolved = realpathSync(probe)
      cache.set(probe, resolved)
      break
    } catch (error) {
      const code = errorCode(error)
      if ((code !== "ENOENT" && code !== "ENOTDIR") || dirname(probe) === probe) break
      suffix.push(basename(probe))
      probe = dirname(probe)
    }
  }
  for (let i = suffix.length - 1; i >= 0; i--) resolved = join(resolved, suffix[i] ?? "")
  cache.set(rawPath, resolved)
  return resolved
}

const looksLikeAbsolutePath = (token: string, platform: NodeJS.Platform): boolean =>
  platform === "win32" ? /^[A-Za-z]:[\\/]/.test(token) || token.startsWith("\\\\") : token.startsWith("/")

function extractCommandPaths(
  command: string,
  platform: NodeJS.Platform,
  skipArgv0: boolean,
  foldedHints: readonly string[] | undefined,
): string[] {
  const trimmed = command.trim()
  if (trimmed.length === 0) return []
  const found: string[] = []
  const tokens = trimmed.split(/\s+/)
  if (!skipArgv0) {
    const quote = trimmed[0] === '"' || trimmed[0] === "'" ? trimmed[0] : ""
    const end = quote ? trimmed.indexOf(quote, 1) : -1
    if (end > 1 && looksLikeAbsolutePath(trimmed.slice(1, end), platform)) found.push(trimmed.slice(1, end))
    const first = tokens[0] ?? ""
    if (looksLikeAbsolutePath(first, platform)) {
      found.push(first)
      const flagIdx = trimmed.indexOf(" -")
      const beforeFlag = (flagIdx > 0 ? trimmed.slice(0, flagIdx) : trimmed).trimEnd()
      if (beforeFlag !== first && beforeFlag.includes(" ")) found.push(beforeFlag)
    }
  }
  if (
    foldedHints !== undefined &&
    foldedHints.length > 0 &&
    !foldedHints.some((h) => foldCase(trimmed, platform).includes(h))
  )
    return found
  for (let i = 1; i < tokens.length; i++) {
    const raw = stripQuotes(tokens[i] ?? "")
    const candidate = raw.includes("=") ? stripQuotes(raw.slice(raw.indexOf("=") + 1)) : raw
    if (looksLikeAbsolutePath(candidate, platform)) found.push(candidate)
  }
  return found
}

const stripQuotes = (token: string): string =>
  token.length >= 2 &&
  ((token.startsWith('"') && token.endsWith('"')) || (token.startsWith("'") && token.endsWith("'")))
    ? token.slice(1, -1)
    : token

const errorCode = (error: unknown): string | undefined => (error as NodeJS.ErrnoException | undefined)?.code
