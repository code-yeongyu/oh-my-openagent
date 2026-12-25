import { mkdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { dirname, join, posix, win32 } from "node:path"
import { zstdDecompressSync } from "node:zlib"
import {
  fileErrorCode,
  holdsFile,
  installFile,
  matchesDigest,
  readFileIfExists,
  removeAbandonedTemporaries,
  renameWhenReleased,
  type FileDigest,
  type RuntimeFileWrites,
} from "./provisioned-file"

export type EmbeddedFile = Blob & {
  name: string
  arrayBuffer?: () => Promise<ArrayBuffer>
  bytes?: () => Promise<Uint8Array>
  text?: () => Promise<string>
}
export type EmbeddedManifestEntry = {
  relPath: string
  sha256: string
  mode: number
  size: number
  /** The embedded asset when it is not the file itself; `sha256` and `size` above stay those of the unpacked file. */
  stored?: { relPath: string; sha256: string; size: number; encoding: "zstd" }
}
export type EmbeddedManifest = {
  omoAiVersion: string
  enginePin: string
  manifestSha: string
  entries: EmbeddedManifestEntry[]
  buildInfo?: unknown
  engineBuild?: unknown
  releaseTarget?: unknown
}

// One spelling per file. On Windows the JS realpath keeps 8.3 short names (RUNNER~1, which tmpdir()
// and homedir() can return) while the running exe reports the long one, so only the native resolver
// meets both; NTFS paths are case-insensitive and may carry the \\?\ prefix (#12769).
// NTFS folds case by upcasing each UTF-16 unit through its upcase table, one unit to one unit, so a
// path is folded the same way: a unit keeps itself unless JS gives it a single-unit uppercase, the
// closest JS has to that table (it is not a byte-for-byte copy of any volume's $UpCase). JS
// toLowerCase() on the whole string folds more (KELVIN SIGN U+212A lowers to "k", which NTFS keeps
// distinct from "K") and toUpperCase() can change the length ("\u00df" becomes "SS") (#12780).
function foldNtfsCase(path: string): string {
  let folded = ""
  for (let index = 0; index < path.length; index += 1) {
    const unit = path[index] as string
    const upper = unit.toUpperCase()
    folded += upper.length === 1 ? upper : unit
  }
  return folded
}

function canonicalExecutablePath(path: string, platform: NodeJS.Platform, realpath: (path: string) => string): string {
  let canonical: string
  try {
    canonical = realpath(path)
  } catch {
    canonical = (platform === "win32" ? win32 : posix).resolve(path)
  }
  if (platform !== "win32") return canonical
  return foldNtfsCase(win32.resolve(canonical.replace(/^\\\\\?\\UNC\\/i, "\\\\").replace(/^\\\\\?\\/, "")))
}

export function isProvisionedExecutable(
  execPath: string,
  expectedPath: string,
  platform: NodeJS.Platform = process.platform,
  realpath: (path: string) => string = realpathSync.native,
): boolean {
  return (
    canonicalExecutablePath(execPath, platform, realpath) === canonicalExecutablePath(expectedPath, platform, realpath)
  )
}

export function stripDeletedExecSuffix(execPath: string): string {
  return execPath.endsWith(" (deleted)") ? execPath.slice(0, -" (deleted)".length) : execPath
}

export function runningExecutablePath(
  argv0 = process.argv[0],
  execPath = process.execPath,
  platform = process.platform,
): string {
  if (platform === "linux") return stripDeletedExecSuffix(execPath)
  return platform === "win32" && argv0.toLowerCase().endsWith(".exe") ? argv0 : execPath
}

export async function embeddedText(file: EmbeddedFile): Promise<string> {
  if (file.text) return file.text()
  if (file.arrayBuffer) return Buffer.from(await file.arrayBuffer()).toString("utf8")
  throw new Error(`embedded asset ${file.name} cannot be read`)
}

async function embeddedBytes(file: EmbeddedFile): Promise<Uint8Array> {
  if (file.bytes) return file.bytes()
  if (file.arrayBuffer) return new Uint8Array(await file.arrayBuffer())
  throw new Error(`embedded asset ${file.name} cannot be read as bytes`)
}

export async function selectRuntimeManifest(embedded: EmbeddedFile[]): Promise<EmbeddedFile | undefined> {
  const exact = embedded.find((file) => file.name === "omo-runtime/runtime-manifest.json")
  if (exact) return exact
  for (const file of embedded) {
    if (!file.name.endsWith("runtime-manifest.json")) continue
    try {
      const parsed = JSON.parse(await embeddedText(file))
      if (typeof parsed?.omoAiVersion === "string" && typeof parsed?.enginePin === "string") return file
    } catch {
      // Non-manifest assets with a similar name are not candidates.
    }
  }
  return undefined
}

/**
 * Unpacks the main payload, everything but the bundled shell. Any failure stops the start. Another start may have
 * finished meanwhile, so a file is never written in place: the marker would vouch for a part of it (#17738).
 */
export async function provisionEmbeddedRuntime(
  manifest: EmbeddedManifest,
  embedded: EmbeddedFile[],
  runtimeDir: string,
  writes: RuntimeFileWrites = { writeFileSync, renameSync: renameWhenReleased },
): Promise<void> {
  mkdirSync(runtimeDir, { recursive: true })
  const marker = join(runtimeDir, ".provisioned")
  const marked = readFileIfExists(marker)?.trim()
  if (marked === manifest.manifestSha) return
  // Another build's marker must not vouch for the files replaced below.
  if (marked !== undefined) rmSync(marker, { force: true })
  const byPath = embeddedByPath(embedded)
  for (const entry of manifest.entries.filter((candidate) => !isBundledShellEntry(candidate))) {
    const destination = join(runtimeDir, entry.relPath)
    // Windows does not let a file that another start already uses be replaced.
    if (holdsFile(destination, entry)) continue
    const bytes = await verifiedBytes(entry, byPath)
    installFile({ ...entry, destination, temporaryDir: runtimeDir }, bytes, writes)
  }
  writes.writeFileSync(marker, `${manifest.manifestSha}\n`, { mode: 0o644 })
}

function embeddedByPath(embedded: EmbeddedFile[]): ReadonlyMap<string, EmbeddedFile> {
  return new Map(embedded.map((file) => [file.name.replace(/^\.\//, "").replace(/^omo-runtime\//, ""), file]))
}

function isBundledShellEntry(entry: EmbeddedManifestEntry): boolean {
  return entry.relPath.startsWith("native/shell/")
}

/**
 * Unpacks the bundled shell (#17368), which omo can start without: a file the disk or the operating system refuses is
 * reported and retried on the next start. Embedded bytes that differ from the manifest mean a corrupt binary and throw.
 *
 * A file that disappears afterwards is put back once per build (#17717). Antivirus software may take it again, so the
 * next loss is only reported, once: whoever has another shell never needs this one, and the bash tool names the file
 * whenever it does (#17738). The markers are in the shell's own folder: deleting it asks for a fresh copy.
 *
 * Installed files are compared by size only, because reading ~76MB at every start costs more than it finds.
 */
export async function provisionBundledShell(
  manifest: EmbeddedManifest,
  embedded: EmbeddedFile[],
  runtimeDir: string,
  writes: RuntimeFileWrites = { writeFileSync, renameSync },
): Promise<void> {
  const entries = manifest.entries.filter(isBundledShellEntry)
  const [first] = entries
  if (first === undefined) return
  const shellDir = join(runtimeDir, ...first.relPath.split("/").slice(0, 3))
  const marker = join(shellDir, ".provisioned")
  const restoredMarker = join(shellDir, ".restored")
  const reportedMarker = join(shellDir, ".reported")
  // Every start, also one with a complete shell: a killed start can leave a file as large as bash.exe.
  const kept = removeAbandonedTemporaries(runtimeDir, new Set(entries.map((entry) => posix.dirname(entry.relPath))))
  // Read before .provisioned: a repair removes that one first, so another start's first repair is not taken for a past one.
  const restored = readFileIfExists(restoredMarker)?.trim() === manifest.manifestSha
  const marked = readFileIfExists(marker)?.trim() === manifest.manifestSha
  const lost = entries.find((entry) => fileSize(join(runtimeDir, entry.relPath)) !== entry.size)
  if (marked && lost === undefined) return
  const writeMarker = (path: string) =>
    attemptShellWrite(path, () => writes.writeFileSync(path, `${manifest.manifestSha}\n`, { mode: 0o644 }))
  if (marked && restored && lost !== undefined) {
    if (readFileIfExists(reportedMarker)?.trim() === manifest.manifestSha) return
    process.stderr.write(
      `omo: bundled_shell_missing_or_changed_again ${join(runtimeDir, lost.relPath)}: allow it in your antivirus software, delete ${shellDir} and start omo again\n`,
    )
    writeMarker(reportedMarker)
    return
  }
  for (const { path, code } of kept) process.stderr.write(`omo: bundled_shell_leftover_kept ${path}: ${code}\n`)
  // Another build's marker must not vouch for the files replaced below.
  if (!attemptShellWrite(marker, () => rmSync(marker, { force: true }))) return
  if (marked && !writeMarker(restoredMarker)) return
  const byPath = embeddedByPath(embedded)
  for (const entry of entries) {
    const bytes = await verifiedBytes(entry, byPath)
    const destination = join(runtimeDir, entry.relPath)
    const file = { ...entry, destination, temporaryDir: dirname(destination) }
    if (!attemptShellWrite(destination, () => installFile(file, bytes, writes))) return
  }
  writeMarker(marker)
}

function attemptShellWrite(path: string, write: () => void): boolean {
  try {
    write()
    return true
  } catch (error) {
    process.stderr.write(`omo: bundled_shell_provision_failed ${path}: ${fileErrorCode(error)}\n`)
    return false
  }
}

async function verifiedBytes(
  entry: EmbeddedManifestEntry,
  byPath: ReadonlyMap<string, EmbeddedFile>,
): Promise<Uint8Array> {
  const asset = entry.stored ?? entry
  const file = byPath.get(asset.relPath.replace(/^\.\//, ""))
  if (!file) throw new Error(`embedded asset missing: ${asset.relPath}`)
  const embedded = requireDigest(await embeddedBytes(file), asset)
  return entry.stored === undefined ? embedded : requireDigest(zstdDecompressSync(embedded), entry)
}

function requireDigest(bytes: Uint8Array, expected: FileDigest & { readonly relPath: string }): Uint8Array {
  if (!matchesDigest(bytes, expected)) throw new Error(`embedded asset integrity mismatch: ${expected.relPath}`)
  return bytes
}

function fileSize(path: string): number | undefined {
  try {
    return statSync(path).size
  } catch {
    return undefined
  }
}
