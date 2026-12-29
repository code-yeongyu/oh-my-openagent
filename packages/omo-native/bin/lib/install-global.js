// @ts-check
// install.update's global package-manager path (`npm i -g` / `bun add -g`): run the manager, retry a file Windows
// holds, and answer what happened. npm keeps the inherited terminal; its debug log, pinned to a fresh directory, is
// where the allowScripts notice is read (#9281). Split from install-calls.js, which picks this path or the versioned one.

import { userHomeDir } from "./agent-dir.js"
import { abortedAnswer, untilAborted } from "./install-abort.js"
import { createNpmLogsDir, parseAllowScriptsNotice, readNpmDebugLogs, removeNpmLogsDir } from "./npm-install-scripts.js"
import { heldInstall } from "./update-held.js"
import { heldTarget, isLockFailure, LOCK_RETRY_DELAYS_MS } from "./update-lock.js"

/**
 * @typedef {import("./install-calls.js").UpdateTarget} UpdateTarget
 * @typedef {import("./install-calls.js").ChildResult} ChildResult
 * @typedef {import("./install-calls.js").Installed} Installed
 * @typedef {import("./install-calls.js").UpdateProgress} UpdateProgress
 * @typedef {import("./install-contract").OmoFailure} Failure
 * @typedef {import("./install-contract").InstallUpdate} InstallUpdate
 * @typedef {import("./install-contract").InstallFailedDetails} InstallFailedDetails
 * @typedef {{
 *   resolved: UpdateTarget,
 *   before: Installed,
 *   target: string | undefined,
 *   run: (command: string, args: string[], options?: Record<string, unknown>) => Promise<ChildResult>,
 *   env: NodeJS.ProcessEnv,
 *   platform: NodeJS.Platform,
 *   sleep: (ms: number) => Promise<void>,
 *   signal: AbortSignal,
 *   progress: (event: UpdateProgress) => void,
 *   readInstalled: () => Installed,
 *   resolveUpdate: (targetVersion?: string) => UpdateTarget,
 *   ports: Record<string, unknown>,
 *   updated: (after: Installed) => import("./install-contract").OmoValue<InstallUpdate>,
 *   installFailed: (details: InstallFailedDetails, message: string) => Failure,
 * }} GlobalInstall
 */

/** @param {ChildResult} result */
const failed = (result) => Boolean(result.signal) || (result.status ?? 1) !== 0

/**
 * @param {GlobalInstall} call
 * @returns {Promise<import("./install-contract").OmoValue<InstallUpdate>>}
 */
export async function globalInstallUpdate(call) {
  const { resolved, before, target, signal, progress, installFailed } = call
  const npmLogsDir = resolved.manager === "npm" ? createNpmLogsDir() : undefined
  /** @param {UpdateTarget} spec */
  const install = async (spec) => {
    const [command, ...argv] = spec.argv
    return call.run(command, argv, {
      stdio: "inherit",
      windowsHide: true,
      // A global install takes its settings from the user, not from the folder omo runs in.
      cwd: userHomeDir(),
      env: { ...call.env, ...spec.env, ...(npmLogsDir ? { npm_config_logs_dir: npmLogsDir } : {}) },
      captureStderr: call.platform === "win32",
      ...(npmLogsDir ? { onBeforeSignalExit: () => removeNpmLogsDir(npmLogsDir) } : {}),
    })
  }
  /** @param {ChildResult} result */
  const heldOnWindows = (result) => call.platform === "win32" && !result.signal && isLockFailure(result.stderr)

  /** @type {ChildResult | undefined} */
  let result
  let npmLog = ""
  try {
    const ran = await installWithRetries(call, install, heldOnWindows)
    if ("answer" in ran) return ran.answer
    result = ran.result
  } finally {
    if (npmLogsDir) {
      npmLog = readNpmDebugLogs(npmLogsDir)
      // A failed npm exit points the user at a log in this directory, so only that case keeps it, and only when npm
      // wrote one. A signal or a spawn error gives no such pointer (npm is killed or never started), so those are
      // cleaned like a success.
      const failedExit = result !== undefined && !result.signal && (result.status ?? 1) !== 0
      if (!failedExit || npmLog === "") removeNpmLogsDir(npmLogsDir)
    }
  }

  if (failed(result) && heldOnWindows(result)) {
    const { readInstalled, resolveUpdate, ports } = call
    const held = await heldInstall({ result, before, install, resolveUpdate, readInstalled, ports, progress, signal })
    if ("stopped_in" in held) return /** @type {Failure} */ (abortedAnswer(signal.reason, held))
    return installFailed(
      { reason: "file_held", attempts: LOCK_RETRY_DELAYS_MS.length + 1, before: before.omo, ...held },
      "Windows would not let the package manager replace a file",
    )
  }
  if (failed(result)) {
    return installFailed(
      { reason: "manager_failed", exit_status: result.status ?? 1, command: resolved.command },
      "the package manager failed",
    )
  }

  const after = call.readInstalled()
  if (target !== undefined && after.omo !== target) {
    return installFailed(
      { reason: "not_moved", before: before.omo, after: after.omo, target, command: resolved.command },
      `omo is still ${after.omo}; ${target} is published`,
    )
  }
  const notice = parseAllowScriptsNotice(npmLog)
  if (notice) progress({ kind: "install_scripts", notice, argv: resolved.argv })
  return call.updated(after)
}

/**
 * Runs the manager, retrying while Windows holds a file. Answers the last child result, or the answer that ends the
 * call early (the manager could not start, or the call was stopped).
 * @param {GlobalInstall} call
 * @param {(spec: UpdateTarget) => Promise<ChildResult>} install
 * @param {(result: ChildResult) => boolean} heldOnWindows
 * @returns {Promise<{ result: ChildResult } | { answer: Failure }>}
 */
async function installWithRetries(call, install, heldOnWindows) {
  const { resolved, signal } = call
  // Stopped while the package manager ran: it was sent SIGTERM, and a partial global install is what the next update
  // installs over.
  const stoppedInstall = () =>
    signal.aborted ? abortedAnswer(signal.reason, { stopped_in: "install", command: resolved.command }) : undefined
  for (let attempt = 0; ; attempt += 1) {
    /** @type {ChildResult} */
    let result
    try {
      result = await install(resolved)
    } catch {
      const answer =
        stoppedInstall() ??
        call.installFailed(
          { reason: "manager_not_started", command: resolved.command },
          "the package manager could not be started",
        )
      return { answer: /** @type {Failure} */ (answer) }
    }
    const stopped = stoppedInstall()
    if (stopped !== undefined) return { answer: /** @type {Failure} */ (stopped) }
    if (!failed(result) || !heldOnWindows(result) || attempt >= LOCK_RETRY_DELAYS_MS.length) return { result }
    const delay = LOCK_RETRY_DELAYS_MS[attempt]
    call.progress({
      kind: "retrying",
      file: heldTarget(result.stderr),
      delay_ms: delay,
      attempt: attempt + 2,
      attempts: LOCK_RETRY_DELAYS_MS.length + 1,
    })
    try {
      await untilAborted(call.sleep(delay), signal)
    } catch (error) {
      const retryStopped = abortedAnswer(error, {
        stopped_in: "install_retry",
        command: resolved.command,
        attempts: attempt + 1,
      })
      if (retryStopped === undefined) throw error
      return { answer: /** @type {Failure} */ (retryStopped) }
    }
  }
}
