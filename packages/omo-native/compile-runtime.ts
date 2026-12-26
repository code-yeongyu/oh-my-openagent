import { createHash, randomUUID } from "node:crypto"
import {
  chmodSync,
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { dirname, join, posix, win32 } from "node:path"
import { zstdDecompressSync } from "node:zlib"
import { pidAnswersSignalZero } from "./trust-retention"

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

/**
 * True when the destination already holds this exact executable. The binary is ~114MB, so
 * re-copying it on every launch costs real wall-clock time for no benefit; size equality is
 * sufficient here because the destination is only ever written from this same source.
 */
function provisionedExecutableMatches(sourcePath: string, destinationPath: string): boolean {
  try {
    return statSync(destinationPath).size === statSync(sourcePath).size
  } catch {
    return false
  }
}

export function materializeProvisionedExecutable(
  sourcePath: string,
  destinationPath: string,
  platform = process.platform,
): void {
  if (provisionedExecutableMatches(sourcePath, destinationPath)) return
  if (existsSync(destinationPath)) {
    try {
      statSync(sourcePath)
    } catch {
      return
    }
  }
  // Workers and separate PID namespaces can share a PID and runtime directory.
  // On Windows the rename may fail with EPERM when the destination is a running executable;
  // in that case, an in-place copy of identical bytes is acceptable.
  const temporaryPath = `${destinationPath}.tmp-${process.pid}-${randomUUID()}`
  try {
    copyFileSync(sourcePath, temporaryPath, constants.COPYFILE_EXCL)
    chmodSync(temporaryPath, 0o755)
    renameSync(temporaryPath, destinationPath)
  } catch (error) {
    if (!existsSync(destinationPath) || !provisionedExecutableMatches(sourcePath, destinationPath)) throw error
  } finally {
    rmSync(temporaryPath, { force: true })
  }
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

export type RuntimeFileWrites = {
  readonly writeFileSync: (path: string, data: string | Uint8Array, options: { readonly mode: number }) => void
  readonly renameSync: (from: string, to: string) => void
}

type FileDigest = Pick<EmbeddedManifestEntry, "sha256" | "size">

/** Unpacks the main payload, everything but the bundled shell. Any failure stops the start. */
export async function provisionEmbeddedRuntime(
  manifest: EmbeddedManifest,
  embedded: EmbeddedFile[],
  runtimeDir: string,
  writes: RuntimeFileWrites = { writeFileSync, renameSync },
): Promise<void> {
  mkdirSync(runtimeDir, { recursive: true })
  const marker = join(runtimeDir, ".provisioned")
  if (readFileIfExists(marker)?.trim() === manifest.manifestSha) return
  const byPath = embeddedByPath(embedded)
  for (const entry of manifest.entries.filter((candidate) => !isBundledShellEntry(candidate))) {
    const bytes = await verifiedBytes(entry, byPath)
    const destination = join(runtimeDir, entry.relPath)
    mkdirSync(dirname(destination), { recursive: true })
    writes.writeFileSync(destination, bytes, { mode: entry.mode })
    chmodSync(destination, entry.mode)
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
 * next loss is only reported. Both markers are in the shell's own folder: deleting it asks for a fresh copy.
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
  // Read before .provisioned: a repair removes that one first, so another start's first repair is not taken for a past one.
  const restored = readFileIfExists(restoredMarker)?.trim() === manifest.manifestSha
  const marked = readFileIfExists(marker)?.trim() === manifest.manifestSha
  const lost = entries.find((entry) => fileSize(join(runtimeDir, entry.relPath)) !== entry.size)
  if (marked && lost === undefined) return
  if (marked && restored && lost !== undefined) {
    process.stderr.write(
      `omo: bundled_shell_removed_again ${join(runtimeDir, lost.relPath)}: allow it in your antivirus software, delete ${shellDir} and start omo again\n`,
    )
    return
  }
  if (existsSync(shellDir)) attemptShellWrite(shellDir, () => removeAbandonedTemporaries(shellDir))
  // Another build's marker must not vouch for the files replaced below.
  if (!attemptShellWrite(marker, () => rmSync(marker, { force: true }))) return
  const writeMarker = (path: string) =>
    attemptShellWrite(path, () => writes.writeFileSync(path, `${manifest.manifestSha}\n`, { mode: 0o644 }))
  if (marked && !writeMarker(restoredMarker)) return
  const byPath = embeddedByPath(embedded)
  for (const entry of entries) {
    const bytes = await verifiedBytes(entry, byPath)
    const destination = join(runtimeDir, entry.relPath)
    if (!attemptShellWrite(destination, () => installShellFile(destination, bytes, entry, writes))) return
  }
  writeMarker(marker)
}

function attemptShellWrite(path: string, write: () => void): boolean {
  try {
    write()
    return true
  } catch (error) {
    if (!(error instanceof Error && "code" in error)) throw error
    process.stderr.write(`omo: bundled_shell_provision_failed ${path}: ${String(error.code)}\n`)
    return false
  }
}

/** A start killed before its rename, or refused the removal, leaves the temporary file of installShellFile behind. */
function removeAbandonedTemporaries(shellDir: string): void {
  for (const name of readdirSync(shellDir, { recursive: true, encoding: "utf8" })) {
    const pid = /\.tmp-(\d+)-[0-9a-f-]{36}$/.exec(name)?.[1]
    if (pid !== undefined && !pidAnswersSignalZero(Number(pid))) rmSync(join(shellDir, name), { force: true })
  }
}

function installShellFile(
  destination: string,
  bytes: Uint8Array,
  entry: EmbeddedManifestEntry,
  writes: RuntimeFileWrites,
): void {
  const temporaryPath = `${destination}.tmp-${process.pid}-${randomUUID()}`
  try {
    mkdirSync(dirname(destination), { recursive: true })
    writes.writeFileSync(temporaryPath, bytes, { mode: entry.mode })
    chmodSync(temporaryPath, entry.mode)
    writes.renameSync(temporaryPath, destination)
  } catch (error) {
    // Windows refuses to replace a running bash.exe; the same bytes from another process are as good.
    if (!existsSync(destination) || !matchesDigest(readFileSync(destination), entry)) throw error
  } finally {
    rmSync(temporaryPath, { force: true })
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

function matchesDigest(bytes: Uint8Array, expected: FileDigest): boolean {
  return bytes.byteLength === expected.size && createHash("sha256").update(bytes).digest("hex") === expected.sha256
}

function fileSize(path: string): number | undefined {
  try {
    return statSync(path).size
  } catch {
    return undefined
  }
}

function readFileIfExists(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8")
  } catch {
    return undefined
  }
}
