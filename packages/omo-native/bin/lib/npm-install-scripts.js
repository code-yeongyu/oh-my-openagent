// @ts-check
// npm 11+ ends a global install with an `install-scripts` warning for install scripts that no `allowScripts`
// entry covers (#9281). npm 11 still runs them ("not yet covered"), npm 12 blocks them. The update never
// passes `--allow-scripts` itself; it only explains the notice, because npm's own suggested command has no
// package name. The notice is read from npm's own debug log, not from the child's output, so npm keeps the
// terminal (colour, progress). The log carries the same `<id> warn install-scripts ...` lines the terminal does.

import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const ALLOW_SCRIPTS_HEADER = /install scripts (blocked because they are not|not yet) covered by allowScripts/
const NOTICE_PACKAGE_LINE = /^(?:npm|\d+) warn install-scripts +((?:@[^/\s@]+\/)?[^@\s]+)(?:@\S+)? \(/gm
// Packages whose install scripts omo does not need; only these are described as safe to skip.
// omo-ai itself is listed for its own postinstall (bin/senpi-patch.mjs): the launcher prepares the engine on
// first launch (ensureEnginePrepared in engine-prepare.js), so omo works without it.
const SKIPPABLE_SCRIPTS = ["omo-ai", "esbuild", "@google/genai", "protobufjs"]

/** @typedef {{ blocked: boolean, packages: string[] }} AllowScriptsNotice */

/**
 * @param {string} log npm debug log text
 * @returns {AllowScriptsNotice | null} null when npm reported no allowScripts notice
 */
export function parseAllowScriptsNotice(log) {
  const header = ALLOW_SCRIPTS_HEADER.exec(log)
  if (!header) return null
  const packages = [...new Set([...log.matchAll(NOTICE_PACKAGE_LINE)].map((match) => match[1]))]
  return { blocked: header[1].startsWith("blocked"), packages }
}

/**
 * The decision behind the guidance: which reported packages omo vouches for (`known`) and which it has not reviewed.
 * @param {AllowScriptsNotice} notice
 */
export function classifyAllowScriptsNotice(notice) {
  return {
    blocked: notice.blocked,
    known: notice.packages.filter((name) => SKIPPABLE_SCRIPTS.includes(name)),
    other: notice.packages.filter((name) => !SKIPPABLE_SCRIPTS.includes(name)),
  }
}

/**
 * A fresh directory for npm's debug log (`npm_config_logs_dir`), or undefined when none can be made: an unusable
 * temp dir only costs the guidance, npm still runs exactly as it did without a logs dir.
 * @returns {string | undefined}
 */
export function createNpmLogsDir() {
  try {
    return mkdtempSync(join(tmpdir(), "omo-npm-logs-"))
  } catch {
    return undefined
  }
}

/** @param {string} dir */
export function removeNpmLogsDir(dir) {
  try {
    rmSync(dir, { recursive: true, force: true })
  } catch {
    // Cleanup (EBUSY/EPERM on Windows) must never change the outcome of an update that already ran.
  }
}

/** @param {string} dir @returns {string} */
export function readNpmDebugLogs(dir) {
  try {
    return readdirSync(dir)
      .filter((name) => /-debug-\d+\.log$/.test(name))
      .sort()
      .map((name) => readFileSync(join(dir, name), "utf8"))
      .join("\n")
  } catch {
    // An unreadable log only means no guidance; it must never fail an update that already ran.
    return ""
  }
}
