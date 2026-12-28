import { PUBLISHED_PACKAGE_NAME } from "../../shared"
import { getBundledVersion } from "../../hooks/auto-update-checker/checker/bundled-version"
import { isPrereleaseVersion } from "../../hooks/auto-update-checker/version-channel"

export const NATIVE_SETUP_COMMAND = "omo setup"

const SCRIPT_SH = "https://get.omo.dev/install.sh"
const SCRIPT_PS1 = "https://get.omo.dev/install.ps1"

export interface NativeInstallPlan {
  readonly command: string
  readonly args: readonly string[]
  /** The same install as the line a user types, the one omo.dev shows. */
  readonly manualCommand: string
}

/** The install script of get.omo.dev, on this plugin's channel: `beta` for a prerelease build, else the script's default. */
export function resolveNativeInstallPlan(
  isWindows: boolean,
  pluginVersion: string = getBundledVersion(),
): NativeInstallPlan {
  const beta = isPrereleaseVersion(pluginVersion)
  if (isWindows) {
    const line = beta ? `& ([scriptblock]::Create((irm ${SCRIPT_PS1}))) beta` : `irm ${SCRIPT_PS1} | iex`
    return {
      command: "powershell",
      args: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", line],
      manualCommand: line,
    }
  }
  const line = `curl -fsSL ${SCRIPT_SH} | bash${beta ? " -s -- beta" : ""}`
  // Without pipefail a failed download would leave bash an empty script, which succeeds.
  return { command: "bash", args: ["-c", `set -o pipefail; ${line}`], manualCommand: line }
}

/**
 * The command every user-facing surface advertises: the install script plus what it cannot do itself, removing the
 * global `omo` of a pre-rename release and offering setup. The tag follows the channel of the running plugin.
 */
export function formatNativeInstallEntryCommand(
  bunAvailable: boolean,
  pluginVersion: string = getBundledVersion(),
): string {
  const tag = isPrereleaseVersion(pluginVersion) ? "@beta" : ""
  return `${bunAvailable ? "bunx" : "npx"} ${PUBLISHED_PACKAGE_NAME}${tag} install --platform=native`
}
