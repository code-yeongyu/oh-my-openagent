// EINTR-resilient filesystem boundary for the memory stack.
//
// The bun-compiled engine surfaces raw EINTR from fs syscalls on macOS under signal load
// (child reaping in the multi-session shared host), which broke live turns: the notice-lock
// candidate open in before_agent_start, the per-tool-call guard scandir, and reflection
// state writes. POSIX defines EINTR as "interrupted before the operation completed", so
// whole-call retry is correct for single-syscall and freshly-opened-descriptor operations.
// The exceptions each live behind a precise seam:
// - multi-syscall writes retry per write(2) with offset tracking (write-all.ts),
// - exclusive ("x"-flag) creates are never auto-retried (creation is ambiguous after EINTR;
//   the owning protocol recovers, e.g. locks/acquire.ts fresh candidates),
// - close(2)/asyncDispose map EINTR to success (descriptor state unspecified, per libuv),
// - FileHandle methods retry only when idempotent (position state forbids replays).
// Memory-stack code imports fs ONLY through this module (no-direct-node-fs tests).

import { Buffer } from "node:buffer"
import * as fsSync from "node:fs"
import * as fsp from "node:fs/promises"

import { renameWithContentionRetry } from "./rename-contention"
import { fsErrorCode, retryOnEintr, retryOnEintrSync } from "./retry"
import { isExclusiveFlag, openSyncWithExclusivePolicy, writeHandleAll, writePathAll } from "./write-all"

export { EINTR_RETRY_CAP, retryOnEintr, retryOnEintrSync } from "./retry"
export { isExclusiveFlag, openSyncWithExclusivePolicy, writeHandleAll } from "./write-all"

type UnknownFunction = (...args: readonly unknown[]) => unknown

function isFunction(value: unknown): value is UnknownFunction {
  return typeof value === "function"
}

function withAsyncRetry(operation: UnknownFunction): UnknownFunction {
  return (...args) => retryOnEintr(async () => operation(...args))
}

function withSyncRetry(operation: UnknownFunction): UnknownFunction {
  return (...args) => retryOnEintrSync(() => operation(...args))
}

export function resilientNamespace<M extends object>(namespace: M, kind: "async" | "sync"): M {
  const wrapFunction = kind === "async" ? withAsyncRetry : withSyncRetry
  const cache = new Map<PropertyKey, unknown>()
  return new Proxy(namespace, {
    get(target, property) {
      if (cache.has(property)) return cache.get(property)
      const value: unknown = Reflect.get(target, property)
      if (!isFunction(value)) return value
      const wrapped = wrapFunction(value)
      const native: unknown = Reflect.get(value, "native")
      if (isFunction(native)) Object.assign(wrapped, { native: wrapFunction(native) })
      cache.set(property, wrapped)
      return wrapped
    },
  })
}

const IDEMPOTENT_HANDLE_METHODS = new Set(["stat", "sync", "datasync", "chmod", "chown", "utimes", "truncate"])

export function wrapFileHandle<H extends object>(handle: H): H {
  return new Proxy(handle, {
    get(target, property) {
      const value: unknown = Reflect.get(target, property)
      if (!isFunction(value)) return value
      const invoke = (args: readonly unknown[]): unknown => Reflect.apply(value, target, [...args])
      if (property === "close" || property === Symbol.asyncDispose) {
        return (...args: readonly unknown[]) => {
          const result = invoke(args)
          if (!(result instanceof Promise)) return result
          return result.catch((error: unknown) => {
            if (fsErrorCode(error) === "EINTR") return undefined
            throw error
          })
        }
      }
      if (typeof property !== "string" || !IDEMPOTENT_HANDLE_METHODS.has(property)) {
        return (...args: readonly unknown[]) => invoke(args)
      }
      return (...args: readonly unknown[]) => {
        const result = invoke(args)
        if (!(result instanceof Promise)) return result
        return result.catch((error: unknown) => {
          if (fsErrorCode(error) !== "EINTR") throw error
          return retryOnEintr(async () => invoke(args))
        })
      }
    },
  })
}

const promises = resilientNamespace(fsp, "async")

/** EINTR-retried like every call here, and retried while Windows briefly holds the target open. */
export function rename(
  from: fsSync.PathLike,
  to: fsSync.PathLike,
  admit?: (begin: () => Promise<void>) => Promise<void>,
): Promise<void> {
  return renameWithContentionRetry(from, to, {
    rename: (source, target) => fsp.rename(source, target),
    platform: process.platform,
    ...(admit === undefined ? {} : { admit }),
  })
}

/**
 * A publish-once rename: many candidates race onto `to` and one wins. Retried like `rename` while Windows holds the
 * target, but a refusal once `published()` says the target exists is a lost race and fails at once (#16540).
 */
export function renameToPublish(
  from: fsSync.PathLike,
  to: fsSync.PathLike,
  published: () => Promise<boolean>,
): Promise<void> {
  return renameWithContentionRetry(from, to, {
    rename: (source, target) => fsp.rename(source, target),
    platform: process.platform,
    published,
  })
}

/** Re-enter the caller's boundary for every EINTR or Windows-contention retry. */
export function renameSyncWithContentionRetry(
  from: fsSync.PathLike,
  to: fsSync.PathLike,
  dispatch: (begin: () => void) => Promise<void>,
): Promise<void> {
  return renameWithContentionRetry(from, to, {
    platform: process.platform,
    rename: (source, target) => dispatch(() => fsSync.renameSync(source, target)),
  })
}
const sync = resilientNamespace(fsSync, "sync")

export const {
  access,
  copyFile,
  cp,
  link,
  lstat,
  mkdtemp,
  readFile,
  readdir,
  readlink,
  realpath,
  rm,
  rmdir,
  stat,
  statfs,
  unlink,
} = promises

export const {
  accessSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  readFileSync,
  readSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeSync,
} = sync

// #15472: a memory store is owner-only whatever the process umask. A file this boundary creates without an explicit
// mode is 0600 and a directory 0700. An explicit mode is kept exactly: path-state restores recorded identities.
export const OWNER_FILE_MODE = 0o600
export const OWNER_DIRECTORY_MODE = 0o700

function ownerOnlyMode(mode: fsSync.Mode | undefined | null, fallback: number): fsSync.Mode {
  return mode === undefined || mode === null ? fallback : mode
}

type MkdirOptions = Parameters<typeof fsSync.mkdirSync>[1]
type WriteOptions = Parameters<typeof fsp.writeFile>[2]

function ownerOnlyMkdirOptions(options: MkdirOptions): fsSync.MakeDirectoryOptions {
  if (options === undefined || options === null) return { mode: OWNER_DIRECTORY_MODE }
  if (typeof options === "object") return { ...options, mode: ownerOnlyMode(options.mode, OWNER_DIRECTORY_MODE) }
  return { mode: ownerOnlyMode(options, OWNER_DIRECTORY_MODE) }
}

function ownerOnlyWriteOptions(options: WriteOptions): Exclude<WriteOptions, string | null | undefined> {
  if (options === undefined || options === null) return { mode: OWNER_FILE_MODE }
  if (typeof options === "string") return { encoding: options, mode: OWNER_FILE_MODE }
  return { ...options, mode: ownerOnlyMode(options.mode, OWNER_FILE_MODE) }
}

export const mkdir = ((path: fsSync.PathLike, options?: MkdirOptions) =>
  promises.mkdir(path, ownerOnlyMkdirOptions(options))) as typeof fsp.mkdir

export const mkdirSync = ((path: fsSync.PathLike, options?: MkdirOptions) =>
  sync.mkdirSync(path, ownerOnlyMkdirOptions(options))) as typeof fsSync.mkdirSync

export const { chmod } = promises
export const { chmodSync } = sync

export const writeFileSync: typeof fsSync.writeFileSync = (file, data, options) =>
  sync.writeFileSync(
    file,
    data,
    typeof file === "number" ? options : (ownerOnlyWriteOptions(options as WriteOptions) as fsSync.WriteFileOptions),
  )

export const { constants, watch } = fsSync

export const open: typeof fsp.open = async (...args) => {
  const openOnce = (): Promise<fsp.FileHandle> => fsp.open(args[0], args[1], ownerOnlyMode(args[2], OWNER_FILE_MODE))
  const handle = await (isExclusiveFlag(args[1] ?? "r") ? openOnce() : retryOnEintr(openOnce))
  return wrapFileHandle(handle)
}

function isHandleTarget(value: fsSync.PathLike | fsp.FileHandle): value is fsp.FileHandle {
  return typeof value === "object" && !(value instanceof URL) && !Buffer.isBuffer(value) && "fd" in value
}

export const writeFile: typeof fsp.writeFile = async (file, data, options) => {
  if (typeof data !== "string" && !(data instanceof Uint8Array)) {
    return fsp.writeFile(file, data, options)
  }
  if (isHandleTarget(file)) {
    const parsed = typeof options === "string" ? { encoding: options } : (options ?? {})
    parsed.signal?.throwIfAborted()
    await writeHandleAll(file, data, parsed.encoding ?? undefined, parsed.signal)
    if (parsed.flush === true) await retryOnEintr(() => file.sync())
    return
  }
  return writePathAll(file, data, ownerOnlyWriteOptions(options), "w")
}

export const appendFile: typeof fsp.appendFile = async (path, data, options) => {
  if (typeof data !== "string" && !(data instanceof Uint8Array)) {
    return fsp.appendFile(path, data, options)
  }
  if (isHandleTarget(path)) {
    const parsed = typeof options === "string" ? { encoding: options } : (options ?? {})
    await writeHandleAll(path, data, parsed.encoding ?? undefined)
    if (parsed.flush === true) await retryOnEintr(() => path.sync())
    return
  }
  return writePathAll(path, data, ownerOnlyWriteOptions(options), "a")
}

export const openSync: typeof fsSync.openSync = (path, flags, mode) =>
  openSyncWithExclusivePolicy(fsSync.openSync, path, flags, ownerOnlyMode(mode, OWNER_FILE_MODE))

// close(2) leaves the descriptor state unspecified after EINTR, so retrying risks closing
// a reused fd; treat EINTR as closed, matching wrapFileHandle's close mapping.
export function closeSync(fd: number): void {
  try {
    fsSync.closeSync(fd)
  } catch (error) {
    if (fsErrorCode(error) !== "EINTR") throw error
  }
}

// Node parity: existsSync never throws, but unlike node's, transient EINTR is retried
// instead of being misread as "missing".
export function existsSync(path: fsSync.PathLike): boolean {
  try {
    retryOnEintrSync(() => fsSync.statSync(path))
    return true
  } catch {
    return false
  }
}

export type { BigIntStats, Dirent, FSWatcher, PathLike, Stats } from "node:fs"
export type { FileHandle } from "node:fs/promises"
