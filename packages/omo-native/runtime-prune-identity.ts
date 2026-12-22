import { lstatSync, readlinkSync, realpathSync, statSync } from "node:fs"
import { basename, dirname, isAbsolute, join, posix, resolve, win32 } from "node:path"

const PRUNE_PREFIX = ".prune-"
const DELETED_SUFFIX = " (deleted)"
const MAX_SYMLINK_HOPS = 16
const MAX_SPACE_JOIN_TOKENS = 12
const PRUNE_ENTRY_PATTERN = /^\.prune-(.+)-(\d+)$/

export type RunningProcess = {
  readonly pid?: number
  readonly command: string
  readonly exe?: string
}

export type RunningProcessInput = string | RunningProcess

export type FolderIdentity = {
  readonly dev: bigint
  readonly ino: bigint
}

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

type ResolvedCandidate = {
  readonly rawPath: string
  readonly normPath: string
  readonly ancestorIds: ReadonlySet<string>
  readonly uncertain: boolean
}

export type ProcessSnapshot = {
  readonly candidates: readonly ResolvedCandidate[]
}

export function parsePruneVersion(entry: string): string | undefined {
  const match = PRUNE_ENTRY_PATTERN.exec(entry)
  return match?.[1]
}

export function foldCase(value: string, platform: NodeJS.Platform): string {
  return platform === "win32" || platform === "darwin" ? value.toLowerCase() : value
}

export function normalizeComparisonPath(rawPath: string, platform: NodeJS.Platform): string {
  const stripped = stripDeletedSuffix(rawPath)
  if (platform === "win32") {
    let cleaned = stripped
    if (/^\\\\\?\\UNC\\/i.test(cleaned)) {
      cleaned = `\\\\${cleaned.slice(8)}`
    } else if (/^\\\\\?\\[A-Za-z]:[\\/]/.test(cleaned)) {
      cleaned = cleaned.slice(4)
    }
    const normalized = win32.normalize(cleaned.replaceAll("/", "\\"))
    const trimmed = trimTrailingSeparator(normalized, "\\", true)
    return trimmed.toLowerCase()
  }
  const normalized = posix.normalize(stripped)
  const trimmed = trimTrailingSeparator(normalized, "/", false)
  if (platform === "darwin") {
    const folded = trimmed.toLowerCase()
    for (const alias of ["/tmp", "/var", "/etc"]) {
      if (folded === alias || folded.startsWith(`${alias}/`)) {
        return `/private${folded}`
      }
    }
    return folded
  }
  return trimmed
}

export function resolveRootIdentity(root: string, platform: NodeJS.Platform): RootIdentity | undefined {
  try {
    const realRoot = realpathSync(root)
    const folderId = readFolderIdentityOrThrow(realRoot)
    return {
      realRoot,
      normRealRoot: normalizeComparisonPath(realRoot, platform),
      folderId,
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
    if (errorCode(error) === "ENOENT") return { kind: "missing" }
    return { kind: "unknown" }
  }
  try {
    const realDir = realpathSync(entryPath)
    const folderId = readFolderIdentityOrThrow(realDir)
    return {
      kind: "ok",
      target: {
        entryPath,
        normEntryPath,
        normRealDir: normalizeComparisonPath(realDir, platform),
        folderId,
      },
    }
  } catch (error) {
    const code = errorCode(error)
    if (isSymlink && code === "ENOENT") {
      return {
        kind: "ok",
        target: {
          entryPath,
          normEntryPath,
          normRealDir: undefined,
          folderId: undefined,
        },
      }
    }
    if (!isSymlink && code === "ENOENT") return { kind: "missing" }
    return { kind: "unknown" }
  }
}

export function createProcessSnapshot(
  entries: readonly RunningProcessInput[],
  platform: NodeJS.Platform,
): ProcessSnapshot {
  const canProbeFs = platform === process.platform
  const pathCache = new Map<string, { readonly path: string; readonly uncertain: boolean }>()
  const statCache = new Map<string, FolderIdentity | null>()
  const candidates: ResolvedCandidate[] = []

  for (const item of entries) {
    const command = typeof item === "string" ? item : item.command
    const exe = typeof item === "string" ? undefined : item.exe
    const rawPaths = new Set<string>()
    if (typeof exe === "string" && exe.trim().length > 0) {
      rawPaths.add(exe.trim())
    }
    for (const extracted of extractCommandPaths(command, platform, canProbeFs)) {
      rawPaths.add(extracted)
    }
    for (const rawPath of rawPaths) {
      const cleaned = stripDeletedSuffix(rawPath)
      const resolved = canProbeFs
        ? resolveExistingOrAncestor(cleaned, pathCache, 0)
        : { path: cleaned, uncertain: false }
      const ancestorIds = canProbeFs ? collectAncestorIds(cleaned, resolved.path, statCache) : EMPTY_SET
      candidates.push({
        rawPath: cleaned,
        normPath: normalizeComparisonPath(resolved.path, platform),
        ancestorIds,
        uncertain: resolved.uncertain,
      })
    }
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
    if (targetIdKey !== undefined && candidate.ancestorIds.has(targetIdKey)) {
      return true
    }
    if (target.normRealDir !== undefined && isInsideDir(candidate.normPath, target.normRealDir, pathSep)) {
      return true
    }
    if (isInsideDir(candidate.normPath, target.normEntryPath, pathSep)) {
      return true
    }
    if (target.normPruningPath !== undefined && isInsideDir(candidate.normPath, target.normPruningPath, pathSep)) {
      return true
    }
    if (normVersion !== undefined && isInsideDir(candidate.normPath, root.normRealRoot, pathSep)) {
      const tail = candidate.normPath.slice(root.normRealRoot.length + pathSep.length)
      const firstSeg = tail.split(pathSep)[0] ?? ""
      if (firstSeg === normVersion) return true
      const pruneVer = parsePruneVersion(firstSeg)
      if (pruneVer !== undefined && pruneVer === normVersion) return true
    }
    if (
      candidate.uncertain &&
      (normVersion === undefined || rawMentionsVersion(candidate.rawPath, normVersion, platform))
    ) {
      return true
    }
  }
  return false
}

const EMPTY_SET: ReadonlySet<string> = new Set<string>()

function stripDeletedSuffix(value: string): string {
  return value.endsWith(DELETED_SUFFIX) ? value.slice(0, -DELETED_SUFFIX.length) : value
}

function trimTrailingSeparator(value: string, pathSep: string, isWin: boolean): string {
  if (value.length <= 1) return value
  if (isWin && /^[A-Za-z]:\\$/.test(value)) return value
  let end = value.length
  while (end > 1 && value[end - 1] === pathSep) {
    if (isWin && end === 3 && value[1] === ":") break
    end -= 1
  }
  return value.slice(0, end)
}

function isInsideDir(candidate: string, directory: string, pathSep: string): boolean {
  if (directory.length === 0) return false
  const prefix = directory.endsWith(pathSep) ? directory : `${directory}${pathSep}`
  return candidate.startsWith(prefix)
}

function idKey(id: FolderIdentity): string {
  return `${id.dev.toString()}:${id.ino.toString()}`
}

function readFolderIdentityOrThrow(filePath: string): FolderIdentity | undefined {
  const st = statSync(filePath, { bigint: true })
  if (st.ino === 0n) return undefined
  return { dev: st.dev, ino: st.ino }
}

function readCachedStat(filePath: string, cache: Map<string, FolderIdentity | null>): FolderIdentity | null {
  const cached = cache.get(filePath)
  if (cached !== undefined) return cached
  try {
    const id = readFolderIdentityOrThrow(filePath) ?? null
    cache.set(filePath, id)
    return id
  } catch {
    cache.set(filePath, null)
    return null
  }
}

function collectAncestorIds(
  rawPath: string,
  resolvedPath: string,
  statCache: Map<string, FolderIdentity | null>,
): ReadonlySet<string> {
  const ids = new Set<string>()
  for (const startPath of rawPath === resolvedPath ? [rawPath] : [rawPath, resolvedPath]) {
    let current = dirname(startPath)
    while (current.length > 0) {
      const id = readCachedStat(current, statCache)
      if (id !== null) ids.add(idKey(id))
      const parent = dirname(current)
      if (parent === current) break
      current = parent
    }
  }
  return ids
}

function resolveExistingOrAncestor(
  rawPath: string,
  cache: Map<string, { readonly path: string; readonly uncertain: boolean }>,
  hops: number,
): { readonly path: string; readonly uncertain: boolean } {
  if (hops === 0) {
    const cached = cache.get(rawPath)
    if (cached !== undefined) return cached
  }
  if (hops > MAX_SYMLINK_HOPS) return { path: rawPath, uncertain: true }
  const computed = computeResolvedPath(rawPath, cache, hops)
  if (hops === 0) cache.set(rawPath, computed)
  return computed
}

function computeResolvedPath(
  rawPath: string,
  cache: Map<string, { readonly path: string; readonly uncertain: boolean }>,
  hops: number,
): { readonly path: string; readonly uncertain: boolean } {
  try {
    return { path: realpathSync(rawPath), uncertain: false }
  } catch (error) {
    const code = errorCode(error)
    if (code !== "ENOENT" && code !== "ENOTDIR") {
      return { path: rawPath, uncertain: true }
    }
  }
  try {
    const ls = lstatSync(rawPath)
    if (ls.isSymbolicLink()) {
      const target = readlinkSync(rawPath)
      const resolvedTarget = isAbsolute(target) ? target : resolve(dirname(rawPath), target)
      return resolveExistingOrAncestor(resolvedTarget, cache, hops + 1)
    }
  } catch (error) {
    const code = errorCode(error)
    if (code !== "ENOENT" && code !== "ENOTDIR") {
      return { path: rawPath, uncertain: true }
    }
  }
  const parent = dirname(rawPath)
  if (parent === rawPath) return { path: rawPath, uncertain: false }
  const parentResolved = resolveExistingOrAncestor(parent, cache, hops)
  return {
    path: join(parentResolved.path, basename(rawPath)),
    uncertain: parentResolved.uncertain,
  }
}

function looksLikeAbsolutePath(token: string, platform: NodeJS.Platform): boolean {
  if (platform === "win32") {
    return /^[A-Za-z]:[\\/]/.test(token) || token.startsWith("\\\\")
  }
  return token.startsWith("/")
}

function extractCommandPaths(command: string, platform: NodeJS.Platform, canProbeFs: boolean): string[] {
  const trimmed = command.trim()
  if (trimmed.length === 0) return []
  const found: string[] = []
  const quote = trimmed[0]
  if (quote === '"' || quote === "'") {
    const end = trimmed.indexOf(quote, 1)
    if (end > 1) {
      const quoted = trimmed.slice(1, end)
      if (looksLikeAbsolutePath(quoted, platform)) found.push(quoted)
    }
  }
  const tokens = trimmed.split(/\s+/)
  const first = tokens[0] ?? ""
  if (looksLikeAbsolutePath(first, platform)) {
    found.push(first)
    if (tokens.length > 1) {
      let combined = first
      const limit = Math.min(tokens.length, MAX_SPACE_JOIN_TOKENS)
      for (let i = 1; i < limit; i++) {
        const nextTok = tokens[i] ?? ""
        if (nextTok.startsWith("-")) break
        combined = `${combined} ${nextTok}`
        if (canProbeFs) {
          if (pathExists(combined) || pathExists(dirname(combined))) {
            found.push(combined)
          }
        } else {
          found.push(combined)
        }
      }
    }
  }
  for (let i = 1; i < tokens.length; i++) {
    const raw = stripQuotes(tokens[i] ?? "")
    if (looksLikeAbsolutePath(raw, platform)) {
      found.push(raw)
      continue
    }
    const eq = raw.indexOf("=")
    if (eq > 0) {
      const rhs = stripQuotes(raw.slice(eq + 1))
      if (looksLikeAbsolutePath(rhs, platform)) found.push(rhs)
    }
  }
  return found
}

function stripQuotes(token: string): string {
  if (
    token.length >= 2 &&
    ((token.startsWith('"') && token.endsWith('"')) || (token.startsWith("'") && token.endsWith("'")))
  ) {
    return token.slice(1, -1)
  }
  return token
}

function pathExists(filePath: string): boolean {
  try {
    lstatSync(filePath)
    return true
  } catch {
    return false
  }
}

function rawMentionsVersion(rawPath: string, normVersion: string, platform: NodeJS.Platform): boolean {
  const folded = foldCase(rawPath, platform)
  return (
    folded.includes(`/${normVersion}/`) ||
    folded.includes(`\\${normVersion}\\`) ||
    folded.includes(`${PRUNE_PREFIX}${normVersion}-`)
  )
}

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code
}
