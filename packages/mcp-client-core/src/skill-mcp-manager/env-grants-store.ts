// Vendored from code-yeongyu/senpi@7be172d526 (senpi#8119, the owner-checked lock release; formatting only).
// Source of truth: packages/coding-agent/src/core/extensions/builtin/mcp/env-grants-store.ts.
// This copy stays: omo-opencode consumes it and has no senpi dependency.
// env-grants-store-drift.test.ts fails when it stops matching the pinned senpi store.
/**
 * Shared native/legacy MCP environment grants, with no senpi-internal imports.
 *
 * File: resolveGrantsStorePath(configDir), where engines MUST pass their already
 * resolved agent/config directory. The standalone default is
 * $XDG_CONFIG_HOME/omo/mcp-env-grants.json (else ~/.config/omo/mcp-env-grants.json).
 * Schema: {version:1,generation:number,grants:{[sha256]:{
 *   label:{project:string,skill:string,server:string},names:string[]}}}.
 * Names are sorted and unique. Neither raw declarations nor environment values,
 * change history, or tombstones are stored. declarationDigest hashes canonical
 * JSON of the complete RAW declaration identity supplied by the engine.
 * Identity keys (shared with the legacy plugin): sourcePath (canonical),
 * sourceKind ("sidecar"|"frontmatter"), projectRoot (canonical), serverName,
 * raw (the complete original server object, no defaults/interpolation), and
 * cwdBase (canonical session cwd, the base for resolving a relative cwd).
 * Object keys sort lexicographically; arrays keep order, undefined object
 * fields are omitted, and JSON has no whitespace. Hash: SHA-256 lowercase hex.
 *
 * Writers lock the path, reread and merge, create a private temporary file,
 * fsync it, rename it atomically, and fsync the directory on POSIX. The lock
 * passes its own onCompromised, which never throws (proper-lockfile's default
 * throws from a heartbeat timer): a lost lock is only recorded, every rename
 * attempt first refuses with GrantsLockLostError (code ELOCKLOST) once the lock
 * was lost, and a lost lock is not released. The lock directory is removed only
 * while the owner token beside it is still this writer's (lockGrantsFile). Revocation
 * completes at the durable write; running engines apply it within watch latency
 * (at most the 5-second fallback interval).
 *
 * observe reconciles latest snapshots, not every generation. Its conservative
 * flag requires invalidating ALL live project-policy connections after skipped
 * generations, counter resets/recreation, or read failure. Otherwise callers
 * invalidate identities whose effective granted set differs from their started
 * set. Watching the containing directory survives atomic rename and creation.
 */
import { createHash, randomUUID } from "node:crypto"
import { type FSWatcher, watch } from "node:fs"
import * as nodeFs from "node:fs"
import { mkdir, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import lockfile from "proper-lockfile"

export interface GrantLabel {
  readonly project: string
  readonly skill: string
  readonly server: string
}
export interface DeclarationIdentity {
  readonly sourcePath: string
  readonly sourceKind: "sidecar" | "frontmatter"
  readonly projectRoot: string
  readonly serverName: string
  readonly raw: Readonly<Record<string, unknown>>
  readonly cwdBase: string
}
export interface Grant {
  readonly label: GrantLabel
  readonly names: readonly string[]
}
export interface GrantSnapshot {
  readonly version: 1
  readonly generation: number
  readonly grants: Readonly<Record<string, Grant>>
}
export interface GrantObservation {
  readonly snapshot: GrantSnapshot
  readonly conservative: boolean
}
interface StoreState {
  readonly snapshot: GrantSnapshot
  readonly inode: string | undefined
  readonly valid: boolean
}
const empty = (): GrantSnapshot => ({ version: 1, generation: 0, grants: {} })
const namePattern = /^[^=\0]+$/
const digestPattern = /^[a-f0-9]{64}$/

export function resolveGrantsStorePath(configDir?: string): string {
  return join(
    resolve(configDir ?? join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "omo")),
    "mcp-env-grants.json",
  )
}
function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
function parse(value: unknown): GrantSnapshot | undefined {
  if (
    !record(value) ||
    value.version !== 1 ||
    !Number.isSafeInteger(value.generation) ||
    typeof value.generation !== "number" ||
    value.generation < 0 ||
    !record(value.grants)
  )
    return
  const grants: Record<string, Grant> = {}
  for (const [digest, entry] of Object.entries(value.grants)) {
    if (!digestPattern.test(digest) || !record(entry) || !record(entry.label) || !Array.isArray(entry.names)) return
    const { project, skill, server } = entry.label
    if (
      typeof project !== "string" ||
      typeof skill !== "string" ||
      typeof server !== "string" ||
      !entry.names.every((name): name is string => typeof name === "string" && namePattern.test(name))
    )
      return
    grants[digest] = { label: { project, skill, server }, names: [...new Set(entry.names)].sort() }
  }
  return { version: 1, generation: value.generation, grants }
}
async function state(path: string): Promise<StoreState> {
  try {
    const file = await open(path, "r")
    try {
      const info = await file.stat()
      const snapshot = parse(JSON.parse(await file.readFile("utf8")))
      return { snapshot: snapshot ?? empty(), inode: `${info.dev}:${info.ino}`, valid: snapshot !== undefined }
    } finally {
      await file.close()
    }
  } catch {
    // Missing, corrupt, or unreadable grants never authorize a name.
    return { snapshot: empty(), inode: undefined, valid: false }
  }
}
export async function read(path = resolveGrantsStorePath()): Promise<GrantSnapshot> {
  return (await state(path)).snapshot
}
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`
  if (record(value))
    return `{${Object.keys(value)
      .filter((key) => value[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`)
      .join(",")}}`
  return JSON.stringify(value) ?? "null"
}
export function declarationDigest(identity: unknown): string {
  return createHash("sha256").update(canonical(identity)).digest("hex")
}
/** The grants lock was lost or reclaimed before the write committed; the write was skipped. */
export class GrantsLockLostError extends Error {
  declare readonly code: "ELOCKLOST"
  constructor(cause: Error) {
    super("MCP grants lock was lost before the write committed; the write was skipped.", { cause })
    this.code = "ELOCKLOST"
    this.name = "GrantsLockLostError"
  }
}
async function update(path: string, mutate: (grants: Record<string, Grant>) => void): Promise<GrantSnapshot> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const lock = await lockGrantsFile(path)
  const temporary = join(dirname(path), `.${basename(path)}.${randomUUID()}.tmp`)
  try {
    const previous = await read(path)
    const grants = { ...previous.grants }
    mutate(grants)
    const next: GrantSnapshot = { version: 1, generation: previous.generation + 1, grants }
    if (!Number.isSafeInteger(next.generation)) throw new RangeError("MCP grant generation exhausted")
    const file = await open(temporary, "wx", 0o600)
    try {
      await file.writeFile(`${JSON.stringify(next)}\n`)
      await file.sync()
    } finally {
      await file.close()
    }
    for (let attempt = 0; ; attempt++) {
      try {
        const lost = lock.lost()
        if (lost !== undefined) throw new GrantsLockLostError(lost)
        await rename(temporary, path)
        break
      } catch (error) {
        // Windows readers (including antivirus) can temporarily deny replacement.
        if (
          process.platform !== "win32" ||
          !record(error) ||
          !["EPERM", "EACCES", "EBUSY"].includes(String(error.code)) ||
          attempt >= 5
        )
          throw error
        await delay(50 * 2 ** attempt)
      }
    }
    if (process.platform !== "win32") {
      const directory = await open(dirname(path), "r")
      try {
        await directory.sync()
      } finally {
        await directory.close()
      }
    }
    return next
  } finally {
    try {
      await rm(temporary, { force: true })
    } finally {
      await lock.release()
    }
  }
}

/**
 * The lock library removes a lock directory by path, on release and on a stale takeover alike, and never checks that
 * it is still the directory this writer created (senpi#6431). A writer that stalled past the stale bound and was taken
 * over would delete the next writer's lock on release. So each writer puts a random owner token beside the lock
 * directory right after acquiring, and its removal goes ahead only while that token is still its own; otherwise it
 * removes nothing and the lock reads as lost. Before the token exists (the library's own takeover of a stale lock)
 * removal is plain, after the stale token. The library's exit-time removal (rmdirSync, an exit handler cannot await) is
 * checked the same way. Once this writer has a token, removal needs a successful, matching read: a read that fails
 * with anything but ENOENT proves nothing about the holder, so the lock stays and the read error is surfaced (the lock
 * goes stale and is taken over at the stale bound, never removed out from under a writer that may hold it).
 */
function ownerCheckedFs(ownToken: () => string | undefined, onForeign: () => void): typeof nodeFs {
  const foreign = (token: string, current: string | undefined, readError: NodeJS.ErrnoException | null): boolean =>
    readError?.code === "ENOENT" || (readError === null && current !== token)
  const unverified = (readError: NodeJS.ErrnoException | null): readError is NodeJS.ErrnoException =>
    readError !== null && readError.code !== "ENOENT"
  const rmdir = (lockDir: string, callback: (error: NodeJS.ErrnoException | null) => void): void => {
    const token = ownToken()
    if (token === undefined) {
      nodeFs.unlink(`${lockDir}.owner`, () => nodeFs.rmdir(lockDir, callback))
      return
    }
    nodeFs.readFile(`${lockDir}.owner`, "utf8", (readError, current) => {
      if (unverified(readError)) {
        callback(readError)
        return
      }
      if (foreign(token, current, readError)) {
        onForeign()
        callback(null)
        return
      }
      nodeFs.unlink(`${lockDir}.owner`, () => nodeFs.rmdir(lockDir, callback))
    })
  }
  const rmdirSync = (lockDir: string): void => {
    const token = ownToken()
    if (token !== undefined) {
      let current: string | undefined
      let readError: NodeJS.ErrnoException | null = null
      try {
        current = nodeFs.readFileSync(`${lockDir}.owner`, "utf8")
      } catch (error) {
        readError = error as NodeJS.ErrnoException
      }
      if (unverified(readError)) throw readError
      if (foreign(token, current, readError)) {
        onForeign()
        return
      }
    }
    try {
      nodeFs.unlinkSync(`${lockDir}.owner`)
    } catch {
      // No token file: nothing to remove beside the directory.
    }
    nodeFs.rmdirSync(lockDir)
  }
  // Deliberately plain node:fs, not the library's default graceful-fs: a grants write takes one lock at a time, so
  // graceful-fs's EMFILE retry buys nothing here. A plain object, never a prototype write: under Bun the node:fs
  // namespace is frozen.
  const copy: Record<string, unknown> = {}
  for (const key in nodeFs) copy[key] = (nodeFs as unknown as Record<string, unknown>)[key]
  return Object.assign(copy, { rmdir, rmdirSync }) as unknown as typeof nodeFs
}

/** The grants file's lock, released only while it is still this writer's. */
async function lockGrantsFile(path: string): Promise<{ release: () => Promise<void>; lost: () => Error | undefined }> {
  let lost: Error | undefined
  let token: string | undefined
  // The library locks `${resolve(path)}.lock` (realpath: false); the owner token sits beside that same directory.
  const lockDir = `${resolve(path)}.lock`
  const release = await lockfile.lock(path, {
    realpath: false,
    stale: 30_000,
    retries: { retries: 100, factor: 1.2, minTimeout: 20, maxTimeout: 200 },
    fs: ownerCheckedFs(
      () => token,
      () => {
        lost ??= Object.assign(new Error("MCP grants lock was taken over by another writer before release"), {
          code: "ECOMPROMISED",
        })
      },
    ),
    onCompromised: (error: Error) => {
      lost ??= error
    },
  })
  // Residual, accepted: a whole-process freeze of at least the 30 s stale bound between the library's mkdir
  // and this token write can still overwrite the next writer's token. That is the same suspend class the lockSync
  // callers accept; no token written after the mkdir can close it.
  try {
    const next = randomUUID()
    await writeFile(`${lockDir}.owner`, next, { mode: 0o600 })
    token = next
  } catch {
    // No token: release falls back to the library's plain removal, never worse than before.
  }
  return {
    release: async () => {
      if (lost === undefined) {
        await release()
        return
      }
      // A lost lock is not released, but this writer's own token beside it goes, and only while it is still ours.
      if (token === undefined) return
      try {
        if ((await readFile(`${lockDir}.owner`, "utf8")) === token) await rm(`${lockDir}.owner`, { force: true })
      } catch {
        // Already gone or replaced: nothing of ours to remove.
      }
    },
    lost: () => lost,
  }
}
export function addGrant(
  path: string,
  digest: string,
  label: GrantLabel,
  names: readonly string[],
): Promise<GrantSnapshot> {
  if (!digestPattern.test(digest) || names.some((name) => !namePattern.test(name))) {
    return Promise.reject(new TypeError("Invalid MCP grant identity or variable name"))
  }
  return update(path, (grants) => {
    grants[digest] = { label, names: [...new Set([...(grants[digest]?.names ?? []), ...names])].sort() }
  })
}
export function revoke(path: string, digest: string, names?: readonly string[]): Promise<GrantSnapshot> {
  return update(path, (grants) => {
    const entry = grants[digest]
    if (!entry) return
    const remaining = names === undefined ? [] : entry.names.filter((name) => !names.includes(name))
    if (remaining.length === 0) delete grants[digest]
    else grants[digest] = { ...entry, names: remaining }
  })
}
export async function list(path = resolveGrantsStorePath()): Promise<readonly (Grant & { readonly digest: string })[]> {
  return Object.entries((await read(path)).grants)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([digest, grant]) => ({ digest, ...grant }))
}
export async function observe(path: string, listener: (event: GrantObservation) => void): Promise<() => void> {
  let previous = await state(path)
  let closed = false
  let watcher: FSWatcher | undefined
  let watchedDirectory: string | undefined
  let queue = Promise.resolve()
  const arm = async () => {
    let directory = dirname(path)
    for (;;) {
      try {
        if ((await stat(directory)).isDirectory()) break
      } catch {
        /* Watch the closest existing ancestor until the config directory appears. */
      }
      const parent = dirname(directory)
      if (parent === directory) break
      directory = parent
    }
    if (closed || (directory === watchedDirectory && watcher !== undefined)) return
    watcher?.close()
    watchedDirectory = directory
    try {
      watcher = watch(directory, { persistent: false }, () => enqueue())
      watcher.on("error", () => {
        watcher?.close()
        watcher = undefined
      })
    } catch {
      watcher = undefined
    } // The mandatory poll also covers unavailable fs.watch.
  }
  const reconcile = async () => {
    if (closed) return
    await arm()
    const current = await state(path)
    if (closed) return
    if (
      current.valid === previous.valid &&
      current.inode === previous.inode &&
      declarationDigest(current.snapshot) === declarationDigest(previous.snapshot)
    )
      return
    const conservative =
      !current.valid ||
      current.snapshot.generation > previous.snapshot.generation + 1 ||
      current.snapshot.generation < previous.snapshot.generation ||
      (current.inode !== previous.inode && current.snapshot.generation <= previous.snapshot.generation)
    previous = current
    listener({ snapshot: current.snapshot, conservative })
  }
  const enqueue = () => {
    queue = queue.then(reconcile, reconcile)
  }
  await arm()
  listener({ snapshot: previous.snapshot, conservative: false })
  await reconcile() // Covers creation/replacement between the initial read and watch registration.
  const timer = setInterval(enqueue, 5_000)
  timer.unref()
  return () => {
    closed = true
    watcher?.close()
    clearInterval(timer)
  }
}
