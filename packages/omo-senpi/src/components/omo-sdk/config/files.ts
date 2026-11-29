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
  rmSync,
  writeFileSync,
} from "node:fs"

import lockfile from "proper-lockfile"

/** An entry as `lstat` sees it, without following a final symlink; device and inode as decimal strings. */
export type ConfigFileEntry = {
  readonly kind: "file" | "directory" | "symlink" | "other"
  readonly mode: number
  readonly dev: string
  readonly ino: string
}

/**
 * The config file-system port: every read the config core makes of an omo config
 * file, an engine settings file or a session record goes through it, so the parity fakes observe each one. It is the
 * omo-config-core loader's read file system, with the two stat answers the engine and session lookups need, and the
 * durable writes `config.edit` and `config.revert` make: an exclusive create that is synced before it returns, a rename,
 * a removal, the directory sync that makes either survive a crash, and the engine's settings lock.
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
  readonly entry: (path: string) => ConfigFileEntry | undefined
  readonly readBytes: (path: string) => Uint8Array
  /** Creates `path` and its missing parents; `mode` applies to the directories it creates. */
  readonly makeDirectory: (path: string, mode?: number) => void
  readonly setMode: (path: string, mode: number) => void
  /** Creates `path`, refusing one that exists, writes `content`, sets `mode` when given and syncs the file. */
  readonly createDurably: (path: string, content: string | Uint8Array, mode?: number) => void
  readonly rename: (from: string, to: string) => void
  readonly remove: (path: string, options?: { readonly force?: boolean }) => void
  readonly syncDirectory: (directory: string) => void
  /** Takes the engine's lock on a settings file; the answer releases it. */
  readonly lockSettings: (path: string) => Promise<() => Promise<void>>
}

const kindOf = (stats: { isFile(): boolean; isDirectory(): boolean; isSymbolicLink(): boolean }) =>
  stats.isSymbolicLink() ? "symlink" : stats.isFile() ? "file" : stats.isDirectory() ? "directory" : "other"

/**
 * The engine's settings-file lock: its settings manager takes `proper-lockfile` on the settings path with
 * `FILE_STORAGE_LOCK_OPTIONS` (`lockfile-policy.js`, read at engine 2026.11.28-1) around its own read-merge-write. The
 * wait is the engine's async budget (about 5.5 s: 100 ms doubling to 1 s).
 */
const ENGINE_SETTINGS_LOCK = {
  realpath: false,
  stale: 30_000,
  update: 10_000,
  retries: { retries: 8, factor: 2, minTimeout: 100, maxTimeout: 1_000 },
} as const

export const NODE_CONFIG_FILES: ConfigFiles = {
  existsSync,
  readFileSync,
  lstatSync,
  realpathSync,
  entry: (path) => {
    const stats = lstatSync(path, { bigint: true, throwIfNoEntry: false })
    return stats === undefined
      ? undefined
      : { kind: kindOf(stats), mode: Number(stats.mode & 0o777n), dev: stats.dev.toString(), ino: stats.ino.toString() }
  },
  readBytes: (path) => readFileSync(path),
  makeDirectory: (path, mode) => {
    mkdirSync(path, { recursive: true, ...(mode === undefined ? {} : { mode }) })
  },
  setMode: (path, mode) => chmodSync(path, mode),
  createDurably: (path, content, mode) => {
    const descriptor = openSync(path, "wx", mode ?? 0o666)
    try {
      writeFileSync(descriptor, content)
      if (mode !== undefined) fchmodSync(descriptor, mode)
      fsyncSync(descriptor)
    } finally {
      closeSync(descriptor)
    }
  },
  rename: (from, to) => renameSync(from, to),
  remove: (path, options) => rmSync(path, { force: options?.force === true }),
  // Windows cannot open a directory to sync it.
  syncDirectory: (directory) => {
    if (process.platform === "win32") return
    const descriptor = openSync(directory, "r")
    try {
      fsyncSync(descriptor)
    } finally {
      closeSync(descriptor)
    }
  },
  lockSettings: (path) => lockfile.lock(path, ENGINE_SETTINGS_LOCK),
}
