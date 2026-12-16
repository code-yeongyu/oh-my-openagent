import { spawn } from "node:child_process"
import { acquireDeviceService, type AcquireOptions } from "./release/acquire.ts"
import { newerInstalledRelease } from "./release/installed.ts"

export type RunCommand = (argv: readonly string[]) => Promise<{ readonly exitCode: number; readonly output: string }>

export type InstallOutcome =
  | { readonly ok: true }
  | {
      readonly ok: false
      readonly state: "update_required" | "service_degraded" | "not_published" | "newer_installed"
      readonly action: string
      /**
       * The service's installer could not confirm this machine's service registration (no reachable service manager, as
       * in a container or a test) and changed nothing: `install_failed` with reason `suppress_failed`.
       */
      readonly suppressed?: true
      /** The installer's reason token (install-service's `reason`, the release refusal): a code, never its output. */
      readonly reason?: string
    }

const INSTALL_TIMEOUT_MS = 120_000

export const runCommand: RunCommand = ([command, ...args]) =>
  new Promise((resolve) => {
    if (command === undefined) return resolve({ exitCode: 1, output: "no command" })
    const child = spawn(command, args, {
      stdio: ["ignore", "pipe", "pipe"],
      timeout: INSTALL_TIMEOUT_MS,
      windowsHide: true,
    })
    const chunks: Buffer[] = []
    child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk))
    child.stderr.on("data", (chunk: Buffer) => chunks.push(chunk))
    child.on("error", (error) => resolve({ exitCode: 1, output: error.message }))
    child.on("close", (code) => resolve({ exitCode: code ?? 1, output: Buffer.concat(chunks).toString("utf8") }))
  })

const firstLine = (text: string): string => text.trim().split(/\r?\n/)[0] ?? ""

// install-service's outcome line when it could not confirm the registration and changed nothing.
const SUPPRESSED = /"kind"\s*:\s*"install_failed".*"reason"\s*:\s*"suppress_failed"/
// install-service's reason token on its outcome line, such as register_failed.
const REASON = /"reason"\s*:\s*"([a-z][a-z0-9_]{0,63})"/

/**
 * Acquires the pinned release, then hands it to the service's own installer: `<binary> install-service --from
 * <release dir>`, which registers, starts and version-checks the service. A newer release that still verifies already in
 * `<state dir>/bin` refuses it as `newer_installed` (omo#13114): an older omo never downgrades the service, even
 * while the newer one is stopped (a release roll restarting it). The check runs before the download, so nothing is
 * fetched in vain, and again after it, right before the installer: the download can take minutes, and a release roll
 * that installs a newer release meanwhile must still win.
 */
export const installDeviceService = async (
  options: AcquireOptions & { readonly run?: RunCommand },
): Promise<InstallOutcome> => {
  const newerRefusal = async (): Promise<InstallOutcome | undefined> => {
    const newer = await newerInstalledRelease({
      stateDir: options.stateDir,
      pinVersion: options.version,
      host: options.host,
      ...(options.releaseKeys === undefined ? {} : { releaseKeys: options.releaseKeys }),
      ...(options.verifyCodeSignature === undefined ? {} : { verifyCodeSignature: options.verifyCodeSignature }),
    })
    if (newer === undefined) return undefined
    return {
      ok: false,
      state: "newer_installed",
      reason: "newer_installed",
      action: `OmO device service ${newer} is already installed on this device, newer than the ${options.version} this omo pins; it was left in place. Update omo to use it.`,
    }
  }
  const before = await newerRefusal()
  if (before !== undefined) return before
  const acquired = await acquireDeviceService(options)
  if (!acquired.ok)
    return {
      ok: false,
      state:
        acquired.refusal === "not_published"
          ? "not_published"
          : acquired.refusal === "update_required" || acquired.refusal === "release_key_invalid"
            ? "update_required"
            : "service_degraded",
      action: acquired.action,
      reason: acquired.refusal,
    }
  const after = await newerRefusal()
  if (after !== undefined) return after
  // Unlike client commands, install-service ignores the state-dir environment override.
  const result = await (options.run ?? runCommand)([
    acquired.binary,
    "install-service",
    "--from",
    acquired.releaseDir,
    "--state-dir",
    options.stateDir,
  ])
  if (result.exitCode === 0) return { ok: true }
  const reason = REASON.exec(firstLine(result.output))?.[1]
  return {
    ok: false,
    ...(SUPPRESSED.test(firstLine(result.output)) ? { suppressed: true as const } : {}),
    ...(reason === undefined ? {} : { reason }),
    state: "service_degraded",
    action: `The OmO device service could not be installed (${firstLine(result.output) || `exit ${result.exitCode}`}). Try again; if it keeps failing, report it with /bug.`,
  }
}
