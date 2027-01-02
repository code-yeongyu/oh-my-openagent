import { createHash, randomUUID, X509Certificate } from "node:crypto"
import { constants, unlinkSync } from "node:fs"
import * as fs from "node:fs/promises"
import { tmpdir, uptime } from "node:os"
import { OMO_HOME_ENV, omoHomeDir, userHomeDir } from "../utils/src/home-directory"
import { basename, dirname, join, resolve } from "node:path"
import type { EngineTrustMarker } from "@code-yeongyu/senpi/engine-trust"
import type { TrustDiagnosticEntry } from "./trust-diagnostics"
import { pidAnswersSignalZero, sweepTrustRetention } from "./trust-retention"
import { attestedOverflowRoot, readUsernsView, type UsernsView } from "./trust-userns"

const MAX_BYTES = 8 * 1024 * 1024
const GENERATION_PREFIX = "# omo-engine-trust-generation"
const GENERATION_HEADER = /^# omo-engine-trust-generation v1 user=([0-9a-f]{64}|none)\n/
const USER_HEADER = "# omo-engine-trust-user v1\n"
const leases = new Set<string>()
const bootAtMs = Date.now() - uptime() * 1000

export class TrustStorageError extends Error {
  constructor(
    readonly code:
      | "trust-user-extras-unrecoverable"
      | "trust-path-unrepresentable"
      | "trust-userns-unattested"
      | "trust-tmpdir-unsafe",
    /** For `trust-tmpdir-unsafe`: the first unsafe directory and what is wrong with it. */
    readonly unsafe?: UnsafeTrustAncestor,
  ) {
    super(code)
  }
}

/** An ancestor that fails the check: what is wrong with it, for a message a person or an agent can act on. */
export class UnsafeTrustAncestor extends Error {
  constructor(
    readonly path: string,
    readonly problem:
      "group-writable" | "world-writable" | "owned by another user" | "a symbolic link or not a directory",
  ) {
    super(problem === "a symbolic link or not a directory" ? "unsafe trust directory" : "unsafe trust ancestor")
  }
}

export function trustDirectory(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string {
  if (env[OMO_HOME_ENV]?.trim()) return join(omoHomeDir(env), "engine-trust")
  return platform === "win32"
    ? join(env.LOCALAPPDATA ?? join(userHomeDir(), "AppData", "Local"), "omo", "engine-trust")
    : join(omoHomeDir(env), "engine-trust")
}

const digest = (bytes: string | Uint8Array): string => createHash("sha256").update(bytes).digest("hex")

export function certificateSet(pems: readonly string[]): string[] {
  return [...new Set(pems.map((pem) => digest(new X509Certificate(pem).raw)))].sort()
}

function serializeCertificates(pems: readonly string[]): string {
  const sorted = new Map<string, string>()
  for (const pem of pems) {
    const cert = new X509Certificate(pem)
    sorted.set(digest(cert.raw), cert.toString().trimEnd() + "\n")
  }
  return [...sorted]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([, pem]) => pem)
    .join("")
}

/** Malformed blocks stay an adoption loaded-set failure, never a partial import. */
function generationCertificates(text: string): { certificates: string[]; malformed: boolean } {
  const certificates: string[] = []
  let malformed = false
  for (const [block] of text.matchAll(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g)) {
    try {
      certificates.push(new X509Certificate(block).toString())
    } catch {
      malformed = true
    }
  }
  return { certificates, malformed }
}

function owned(stat: { uid: number; mode: number }, mode: number): boolean {
  return process.platform === "win32" || (stat.uid === process.getuid?.() && (stat.mode & 0o777) === mode)
}

export interface AncestorStat {
  readonly directory: boolean
  readonly symlink: boolean
  readonly mode: number
  readonly uid: number
  readonly dev: bigint
  readonly ino: bigint
}

export type AncestorVerdict = "ok" | "unsafe-directory" | "unsafe-ancestor" | "unattested"

/**
 * One ancestor of a trust directory: a real directory, never a link, not group/other-writable unless
 * sticky, and owned by root or the current uid. Inside a user namespace an overflow-owned ancestor counts
 * as root only when the launcher attested that exact path and inode (senpi#5334); any other unmapped owner
 * there is the named refusal, because the real owner cannot be seen.
 */
export function judgeAncestor(
  view: UsernsView | null,
  path: string,
  stat: AncestorStat,
  selfUid: number | undefined,
  platform: NodeJS.Platform,
): AncestorVerdict {
  if (!stat.directory || stat.symlink) return "unsafe-directory"
  if (platform === "win32") return "ok"
  if ((stat.mode & 0o022) !== 0 && (stat.mode & 0o1000) === 0) return "unsafe-ancestor"
  if (stat.uid === 0 || stat.uid === selfUid) return "ok"
  if (view !== null && attestedOverflowRoot(view, path, stat)) return "ok"
  if (view?.namespaced && (view.overflowUid === null || stat.uid === view.overflowUid)) return "unattested"
  return "unsafe-ancestor"
}

/**
 * The problem named for a refused ancestor. The write bits are named only when they are what refused it: a sticky
 * writable directory is accepted for its write bits and refused for its owner, so naming it world/group-writable
 * would print a remedy (`chmod go-w`) that is not the problem and that a non-owner cannot run.
 */
export function unsafeAncestorProblem(mode: number): UnsafeTrustAncestor["problem"] {
  if ((mode & 0o022) === 0 || (mode & 0o1000) !== 0) return "owned by another user"
  return (mode & 0o002) !== 0 ? "world-writable" : "group-writable"
}

/** Ancestors may be system-owned (/home, /tmp); none may redirect through a link. */
async function ancestors(path: string): Promise<void> {
  let current = resolve(path)
  const view = process.platform === "linux" ? readUsernsView(process.env) : null
  for (;;) {
    const stat = await fs.lstat(current, { bigint: true })
    const verdict = judgeAncestor(
      view,
      current,
      {
        directory: stat.isDirectory(),
        symlink: stat.isSymbolicLink(),
        mode: Number(stat.mode),
        uid: Number(stat.uid),
        dev: stat.dev,
        ino: stat.ino,
      },
      process.getuid?.(),
      process.platform,
    )
    if (verdict === "unsafe-directory") throw new UnsafeTrustAncestor(current, "a symbolic link or not a directory")
    if (verdict === "unsafe-ancestor") {
      throw new UnsafeTrustAncestor(current, unsafeAncestorProblem(Number(stat.mode)))
    }
    if (verdict === "unattested") throw new TrustStorageError("trust-userns-unattested")
    const parent = dirname(current)
    if (parent === current) return
    current = parent
  }
}

async function privateDirectory(path: string): Promise<void> {
  await ancestors(path)
  if (!owned(await fs.lstat(path), 0o700)) throw new Error("trust directory is not private")
}

async function createPrivateDirectory(path: string): Promise<void> {
  const parent = dirname(path)
  if (parent !== path) {
    try {
      await ancestors(parent)
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error
      await createPrivateDirectory(parent)
    }
  }
  await fs.mkdir(path, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "EEXIST") throw error
  })
  await privateDirectory(path)
}


/**
 * Reclaim sibling `omo-engine-trust-*` fallback directories under TMPDIR that have no live leases and
 * are older than `MIN_AGE_MS`. A directory with any lease whose pid is still alive is left alone, so a
 * concurrent omo process is never disturbed. The current directory is never removed.
 */
const MIN_FALLBACK_AGE_MS = 60 * 60 * 1000
const LEASE_PATTERN = /^([0-9a-f]{64})\.([1-9][0-9]*)$/

function hasLiveLease(directory: string): Promise<boolean> {
  return fs.readdir(join(directory, "leases")).then(
    (entries) =>
      Promise.all(
        entries
          .filter((entry) => LEASE_PATTERN.test(entry))
          .map(async (entry) => {
            const pid = Number(LEASE_PATTERN.exec(entry)?.[2])
            try {
              process.kill(pid, 0)
              return true
            } catch (error) {
              return error instanceof Error && "code" in error && error.code === "EPERM"
            }
          }),
      ).then((alive) => alive.some(Boolean)),
    () => false,
  )
}

async function sweepTrustFallbacks(current: string): Promise<number> {
  const directory = dirname(current)
  const entries = await fs.readdir(directory)
  let removed = 0
  for (const entry of entries) {
    if (!entry.startsWith("omo-engine-trust-")) continue
    const candidate = join(directory, entry)
    if (candidate === current) continue
    try {
      const stat = await fs.lstat(candidate)
      if (!stat.isDirectory() || stat.isSymbolicLink()) continue
      if (Date.now() - stat.mtimeMs < MIN_FALLBACK_AGE_MS) continue
      if (await hasLiveLease(candidate)) continue
      await fs.rm(candidate, { recursive: true, force: true })
      removed++
    } catch {
      // A vanished or unreadable entry is not an error for a best-effort sweep.
    }
  }
  return removed
}

export async function temporaryTrustDirectory(platform: NodeJS.Platform): Promise<string> {
  const directory = await fs.mkdtemp(join(await fs.realpath(tmpdir()), "omo-engine-trust-"))
  try {
    await fs.chmod(directory, 0o700)
    await privateDirectory(directory)
    if (directory.includes(platform === "win32" ? ";" : ":")) throw new TrustStorageError("trust-path-unrepresentable")
    // Design 5.4: reclaim abandoned fallbacks from earlier launches; best effort, never fails the start.
    try {
      await sweepTrustFallbacks(directory)
    } catch {}
    return directory
  } catch (error) {
    // Until the caller takes ownership, a rejected fallback should still be empty.
    await fs.rmdir(directory).catch(() => {})
    if (error instanceof UnsafeTrustAncestor) throw new TrustStorageError("trust-tmpdir-unsafe", error)
    throw error
  }
}

export async function prepareTrustDirectory(requested: string, platform: NodeJS.Platform) {
  const codes: TrustDiagnosticEntry[] = []
  let directory = requested
  try {
    if (requested.includes(platform === "win32" ? ";" : ":")) throw new Error("unrepresentable trust path")
    await createPrivateDirectory(requested)
  } catch {
    directory = await temporaryTrustDirectory(platform)
    codes.push({ code: "trust-dir-unsafe" })
  }
  if (directory === requested && (platform === "linux" || platform === "darwin")) {
    try {
      // A Seatbelt profile refuses the create, not reliably the access check, so macOS tries one (#17681).
      if (platform === "darwin") await fs.rmdir(await fs.mkdtemp(join(requested, ".write-probe-")))
      else await fs.access(requested, constants.W_OK)
    } catch {
      directory = await temporaryTrustDirectory(platform)
      codes.push({ code: "trust-dir-readonly" })
    }
  }
  if (directory.includes(platform === "win32" ? ";" : ":")) throw new TrustStorageError("trust-path-unrepresentable")
  return { directory, codes }
}

async function readOwnedTrustFile(path: string): Promise<string> {
  await ancestors(dirname(path))
  const before = await fs.lstat(path)
  if (!before.isFile() || before.isSymbolicLink()) throw new Error("trust file is not regular")
  const file = await fs.open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const stat = await file.stat()
    if (
      !stat.isFile() ||
      !owned(stat, 0o600) ||
      stat.size > MAX_BYTES ||
      stat.dev !== before.dev ||
      stat.ino !== before.ino
    )
      throw new Error("unsafe trust file")
    const bytes = Buffer.alloc(stat.size + 1)
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0)
    if (bytesRead !== stat.size) throw new Error("trust file changed")
    return bytes.subarray(0, bytesRead).toString("utf8")
  } finally {
    await file.close()
  }
}

async function atomicWrite(path: string, text: string): Promise<void> {
  const temporary = join(dirname(path), `.${basename(path)}.${randomUUID()}`)
  const file = await fs.open(temporary, "wx", 0o600)
  try {
    await file.writeFile(text)
    await file.sync()
  } finally {
    await file.close()
  }
  try {
    await fs.rename(temporary, path)
  } finally {
    await fs.unlink(temporary).catch(() => {})
  }
}

async function immutableFile(
  directory: string,
  prefix: string,
  text: string,
): Promise<{ file: string; sha256: string; codes: TrustDiagnosticEntry[] }> {
  if (Buffer.byteLength(text) > MAX_BYTES) throw new Error("trust generation exceeds 8 MiB")
  const sha256 = digest(text)
  const file = join(directory, `${prefix}${sha256}.pem`)
  try {
    if ((await readOwnedTrustFile(file)) === text) {
      // Reuse is use: retention ranks by mtime, and the caller is about to hand this path out (5.3).
      const now = new Date()
      // A failed refresh leaves this generation ranked as old, so it is reported like a failed lease.
      const codes: TrustDiagnosticEntry[] = await fs.utimes(file, now, now).then(
        () => [],
        () => [{ code: "trust-lease-failed" }],
      )
      return { file, sha256, codes }
    }
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error
  }
  await atomicWrite(file, text)
  return { file, sha256, codes: [] }
}

export async function recoverUserExtras(
  incoming: string | undefined,
  loaded: () => readonly string[],
  knownGeneration = false,
) {
  // Only the empty generation is addressed without a native extra path. If its loaded set
  // mismatched, those unexpected roots are not user input for the next generation.
  if (incoming === undefined && knownGeneration) return { certificates: [], recognized: true }
  if (incoming === undefined) return { certificates: [...loaded()], recognized: false }
  let prefix: string
  try {
    const file = await fs.open(incoming, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0))
    try {
      if (!(await file.stat()).isFile()) throw new Error("extra file is not regular")
      const bytes = Buffer.alloc(256)
      const { bytesRead } = await file.read(bytes, 0, bytes.length, 0)
      prefix = bytes.subarray(0, bytesRead).toString("utf8")
    } finally {
      await file.close()
    }
  } catch {
    // A removed addressed generation must never turn its cached automatic roots into U.
    const certificates = [...loaded()]
    if (knownGeneration || certificates.length !== 0) throw new TrustStorageError("trust-user-extras-unrecoverable")
    return { certificates, recognized: false }
  }
  if (!prefix.startsWith(GENERATION_PREFIX)) {
    if (knownGeneration) throw new TrustStorageError("trust-user-extras-unrecoverable")
    return { certificates: [...loaded()], recognized: false }
  }
  const user = GENERATION_HEADER.exec(prefix)?.[1]
  if (user === "none") return { certificates: [], recognized: true }
  if (user === undefined) throw new TrustStorageError("trust-user-extras-unrecoverable")
  try {
    const text = await readOwnedTrustFile(join(dirname(incoming), `u-${user}.pem`))
    if (!text.startsWith(USER_HEADER) || digest(text) !== user) throw new Error("wrong user file")
    const parsed = generationCertificates(text)
    if (parsed.malformed || serializeCertificates(parsed.certificates) !== text.slice(USER_HEADER.length))
      throw new Error("invalid user file")
    return { certificates: parsed.certificates, recognized: true }
  } catch {
    throw new TrustStorageError("trust-user-extras-unrecoverable")
  }
}

export async function writeTrustGeneration(
  directory: string,
  automatic: readonly string[],
  extras: readonly string[],
  user: readonly string[],
) {
  const userFile =
    user.length === 0 ? null : await immutableFile(directory, "u-", USER_HEADER + serializeCertificates(user))
  const header = `${GENERATION_PREFIX} v1 user=${userFile?.sha256 ?? "none"}\n`
  const generation = await immutableFile(
    directory,
    "",
    header + serializeCertificates([...automatic, ...extras, ...user]),
  )
  return {
    file: generation.file,
    sha256: generation.sha256,
    user: userFile?.sha256 ?? null,
    codes: [...(userFile?.codes ?? []), ...generation.codes],
  }
}

export async function verifyTrustGeneration(marker: EngineTrustMarker) {
  const text = await readOwnedTrustFile(marker.file)
  const user = GENERATION_HEADER.exec(text)?.[1]
  if (
    basename(marker.file) !== `${marker.sha256}.pem` ||
    digest(text) !== marker.sha256 ||
    user !== (marker.user ?? "none")
  )
    throw new Error("generation mismatch")
  return generationCertificates(text)
}

export async function verifyTrustDefaults(
  defaults: NonNullable<EngineTrustMarker["defaults"]>,
  platform: NodeJS.Platform,
): Promise<void> {
  if ([defaults.file, defaults.dir].some((path) => path.includes(platform === "win32" ? ";" : ":")))
    throw new Error("split closure path")
  if ((await readOwnedTrustFile(defaults.file)) !== "") throw new Error("nonempty closure file")
  await privateDirectory(defaults.dir)
  if ((await fs.readdir(defaults.dir)).length !== 0) throw new Error("nonempty closure directory")
}

export async function createTrustDefaults(directory: string) {
  // A damaged closure is never modified in place: existing engines may still name it.
  const parent = join(directory, "defaults")
  await createPrivateDirectory(parent)
  const defaults = { file: join(parent, "empty.pem"), dir: join(parent, "empty.d") }
  await createPrivateDirectory(defaults.dir)
  try {
    await fs.writeFile(defaults.file, "", { flag: "wx", mode: 0o600 })
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error
  }
  await verifyTrustDefaults(defaults, process.platform)
  return defaults
}

type GenerationName = Pick<EngineTrustMarker, "file" | "sha256">

/** 5.3: `leases/<sha256>.<pid>` holding `{ v, pid, bootAtMs }`, renamed into place, so the same pid replaces its lease. */
export async function leaseTrustGeneration(marker: GenerationName, pid = process.pid): Promise<TrustDiagnosticEntry[]> {
  const directory = dirname(marker.file)
  try {
    await createPrivateDirectory(join(directory, "leases"))
    const path = join(directory, "leases", `${marker.sha256}.${pid}`)
    await atomicWrite(path, JSON.stringify({ v: 1, pid, bootAtMs }))
    // Only this process's own leases end with it. A lease written for another pid (`trust ensure
    // --lease-pid`) must outlive this process; it dies when that pid does.
    if (pid === process.pid) {
      if (leases.size === 0)
        process.once("exit", () => {
          for (const lease of leases) {
            try {
              unlinkSync(lease)
            } catch {}
          }
        })
      leases.add(path)
    }
    const now = new Date()
    await fs.utimes(marker.file, now, now)
    return []
  } catch {
    return [{ code: "trust-lease-failed" }]
  }
}

export async function retainTrustGeneration(marker: GenerationName): Promise<void> {
  await sweepTrustRetention({
    directory: dirname(marker.file),
    current: marker.sha256,
    bootAtMs,
    isPidAlive: pidAnswersSignalZero,
  })
}
