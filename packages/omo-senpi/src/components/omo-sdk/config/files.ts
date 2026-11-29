import { randomBytes } from "node:crypto"
import {
  chmodSync,
  closeSync,
  existsSync,
  fchmodSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { dirname } from "node:path"

import lockfile from "proper-lockfile"

/** What `lstat` (never following a link) says of a path, with its device and inode as decimal strings. */
export type FileIdentity = {
  readonly isFile: boolean
  readonly isDirectory: boolean
  readonly isSymbolicLink: boolean
  readonly mode: number
  readonly dev: string
  readonly ino: string
}

/**
 * The config file-system port: every read the config core makes of an omo config file, an engine settings file, a
 * session record or an edit record, and every write config.edit and config.revert make, goes through it, so the parity
 * fakes observe each one. Its read side is the omo-config-core loader's read file system, with the stat answers the
 * engine and session lookups need; its write side is durable (each new file and each rename or removal is fsynced).
 */
export type ConfigFiles = {
  readonly existsSync: (path: string) => boolean
  readonly readFileSync: (path: string, encoding: "utf-8") => string
  readonly lstatSync: (path: string) => {
    readonly isSymbolicLink: () => boolean
    readonly isDirectory: () => boolean
    readonly isFile: () => boolean
  }
  readonly realpathSync: (path: string) => string
  /** The file's bytes, for its digest. */
  readonly readBytes: (path: string) => Uint8Array
  /** Undefined when nothing is at the path. */
  readonly identity: (path: string) => FileIdentity | undefined
  readonly makeDirectory: (path: string, mode?: number) => void
  readonly setMode: (path: string, mode: number) => void
  /** Creates the file, failing with EEXIST when one is there, and fsyncs it before it returns. */
  readonly createFile: (path: string, content: string | Uint8Array, mode?: number) => void
  /** Renames, then fsyncs the destination's directory. */
  readonly rename: (from: string, to: string) => void
  /** Unlinks, then fsyncs the directory. */
  readonly remove: (path: string) => void
  readonly syncDirectory: (path: string) => void
  /** The engine's settings-file lock on the path; resolves to its release. */
  readonly lock: (path: string) => Promise<() => Promise<void>>
  /** The id of the next edit record: it names the record's file. */
  readonly recordId: () => string
}

/**
 * The engine's settings-file lock: its settings manager takes `proper-lockfile` on the settings path with
 * `FILE_STORAGE_LOCK_OPTIONS` (`lockfile-policy.js`, read at engine 2026.11.28-1) around its own read-merge-write. The
 * wait is the engine's async budget (about 5.5 s: 100 ms doubling to 1 s). omo's own config writer holds no lock.
 */
const ENGINE_SETTINGS_LOCK = {
  realpath: false,
  stale: 30_000,
  update: 10_000,
  retries: { retries: 8, factor: 2, minTimeout: 100, maxTimeout: 1_000 },
} as const

/** fsyncs a directory so a rename or removal in it survives a crash; Windows cannot open a directory to sync it. */
function syncDirectory(directory: string): void {
  if (process.platform === "win32") return
  const descriptor = openSync(directory, "r")
  try {
    fsyncSync(descriptor)
  } finally {
    closeSync(descriptor)
  }
}

export const NODE_CONFIG_FILES: ConfigFiles = {
  existsSync,
  readFileSync,
  lstatSync,
  realpathSync,
  readBytes: (path) => readFileSync(path),
  identity: (path) => {
    const stats = lstatSync(path, { bigint: true, throwIfNoEntry: false })
    return stats === undefined
      ? undefined
      : {
          isFile: stats.isFile(),
          isDirectory: stats.isDirectory(),
          isSymbolicLink: stats.isSymbolicLink(),
          mode: Number(stats.mode & 0o777n),
          dev: stats.dev.toString(),
          ino: stats.ino.toString(),
        }
  },
  makeDirectory: (path, mode) => {
    mkdirSync(path, mode === undefined ? { recursive: true } : { recursive: true, mode })
  },
  setMode: chmodSync,
  createFile: (path, content, mode) => {
    const descriptor = openSync(path, "wx", mode ?? 0o666)
    try {
      writeFileSync(descriptor, content)
      if (mode !== undefined) fchmodSync(descriptor, mode)
      fsyncSync(descriptor)
    } finally {
      closeSync(descriptor)
    }
  },
  rename: (from, to) => {
    renameSync(from, to)
    syncDirectory(dirname(to))
  },
  remove: (path) => {
    unlinkSync(path)
    syncDirectory(dirname(path))
  },
  syncDirectory,
  lock: (path) => lockfile.lock(path, ENGINE_SETTINGS_LOCK),
  recordId: () => randomBytes(16).toString("hex"),
}
