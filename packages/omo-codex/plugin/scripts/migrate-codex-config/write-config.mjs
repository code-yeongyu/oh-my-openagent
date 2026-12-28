import {
  chmodSync,
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { basename, dirname, join, resolve } from "node:path"

import { asHomeOwner } from "./as-home-owner.mjs"

/** Only the owner reads and writes the Codex home's `config.toml`. */
const CODEX_CONFIG_MODE = 0o600
/** What follows the config's name in a clean-up's backup: `.backup-2026-12-01T10-11-12-345Z`. */
const BACKUP_SUFFIX = /^\.backup-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z$/
const RENAME_RETRY_DELAYS_MS = [10, 25, 50]
/** Windows has neither flag. Without the second one, opening a pipe would wait for its other end. */
const OPEN_NO_LINK = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)

/** The config's text, empty when there is none. */
export function readConfig(configPath) {
  return asHomeOwner(dirname(configPath), () => ignoring(["ENOENT"], () => readFileSync(configPath, "utf8")) ?? "")
}

/** Replaces the config in one step. An existing file keeps its mode, a new one is owner-only, a link stays. */
export function writeConfig(configPath, content) {
  asHomeOwner(dirname(configPath), () => {
    mkdirSync(dirname(configPath), { recursive: true })
    const target = resolveLink(configPath)
    const mode = ignoring(["ENOENT"], () => statSync(target))?.mode ?? CODEX_CONFIG_MODE
    try {
      replaceFile(target, content, mode & 0o777)
    } catch (error) {
      // A file mounted by itself, as in a dev container, can be written but not replaced.
      if (!hasCode(error, ["EBUSY"])) throw error
      writeFileSync(target, content, { mode: CODEX_CONFIG_MODE })
    }
  })
}

/** Makes the config and the backups of earlier clean-ups owner-only, without touching their content. */
export function ensureOwnerOnly(configPath) {
  asHomeOwner(dirname(configPath), () => {
    closeToOthers(resolveLink(configPath))
    const directory = dirname(configPath)
    for (const name of ignoring(["ENOENT"], () => readdirSync(directory)) ?? []) {
      if (!name.startsWith(basename(configPath)) || !BACKUP_SUFFIX.test(name.slice(basename(configPath).length)))
        continue
      closeToOthers(join(directory, name))
    }
  })
}

function replaceFile(target, content, mode) {
  const temporaryPath = join(dirname(target), `.tmp-${basename(target)}-${process.pid}-${Date.now()}`)
  try {
    writeFileSync(temporaryPath, content, { mode: CODEX_CONFIG_MODE, flag: "wx" })
    chmodSync(temporaryPath, mode)
    renameWithRetry(temporaryPath, target)
  } catch (error) {
    rmSync(temporaryPath, { force: true })
    throw error
  }
}

/** The file a config path stands for, also when it is a link whose target does not exist yet. */
function resolveLink(path) {
  const real = ignoring(["ENOENT"], () => realpathSync(path))
  if (real !== undefined) return real
  const link = ignoring(["ENOENT"], () => readlinkSync(path))
  return link === undefined ? path : resolve(dirname(path), link)
}

// Leaves a link alone. A file of another user or on a read-only disk keeps its mode: only its owner can change it, and
// that must not stop Codex from starting.
function closeToOthers(path) {
  if (!ignoring(["ENOENT"], () => lstatSync(path))?.isFile()) return
  let file
  try {
    // Checked and changed through one open file: the name can stand for another file by the next call.
    file = openSync(path, OPEN_NO_LINK)
    const stats = fstatSync(file)
    if (!stats.isFile() || (stats.mode & 0o077) === 0) return
    try {
      fchmodSync(file, CODEX_CONFIG_MODE)
    } catch (error) {
      // An earlier run as the superuser left it. Its folder's owner can put an own copy in its place.
      if (stats.uid !== 0 || process.geteuid?.() === 0 || !hasCode(error, ["EPERM"])) throw error
      replaceFile(path, readFileSync(file, "utf8"), CODEX_CONFIG_MODE)
    }
  } catch (error) {
    if (!hasCode(error, ["EPERM", "EROFS", "ELOOP", "EACCES", "ENOENT"])) throw error
  } finally {
    if (file !== undefined) closeSync(file)
  }
}

// Windows refuses to replace a file another process has open for a moment. The wait is synchronous for asHomeOwner.
function renameWithRetry(from, to) {
  for (const delayMs of RENAME_RETRY_DELAYS_MS) {
    try {
      return renameSync(from, to)
    } catch (error) {
      if (!hasCode(error, ["EPERM", "EBUSY"])) throw error
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delayMs)
    }
  }
  renameSync(from, to)
}

function hasCode(error, codes) {
  return codes.includes(error?.code)
}

function ignoring(codes, work) {
  try {
    return work()
  } catch (error) {
    if (hasCode(error, codes)) return undefined
    throw error
  }
}
