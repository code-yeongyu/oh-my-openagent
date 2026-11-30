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

import { platformSecure } from "@oh-my-opencode/device-service-core/owner-only"
import lockfile from "proper-lockfile"

import type { ConfigFiles } from "./types"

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

/**
 * The production port. It supplies every stat and write the config core uses, so the no-link fallback of an optional stat
 * can only ever apply to a test's fake port: a symlink that leaves the sessions tree is always seen and refused here, and
 * `config.edit` and `config.revert` always run with their symlink and inode checks.
 */
export const NODE_CONFIG_FILES: Required<ConfigFiles> = {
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
  secure: (path, kind) => platformSecure(path, kind, "existing"),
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

/** The production port as the config runtime file hands it to the root's shell, which keeps no file-system code of its own. */
export const nodeConfigFiles = (): Required<ConfigFiles> => NODE_CONFIG_FILES
