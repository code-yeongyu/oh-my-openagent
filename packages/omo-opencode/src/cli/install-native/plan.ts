import { win32 } from "node:path"
import installPs1 from "../../../../get-worker/scripts/install.ps1" with { type: "text" }
import installSh from "../../../../get-worker/scripts/install.sh" with { type: "text" }
import { PUBLISHED_PACKAGE_NAME } from "../../shared"
import { getBundledVersion } from "../../hooks/auto-update-checker/checker/bundled-version"
import { isPrereleaseVersion } from "../../hooks/auto-update-checker/version-channel"

export const NATIVE_SETUP_COMMAND = "omo setup"

const SCRIPT_SH = "https://get.omo.dev/install.sh"
const SCRIPT_PS1 = "https://get.omo.dev/install.ps1"

export interface NativeInstallPlan {
  readonly command: string
  /** The arguments before the script's path and the ones after it. */
  readonly args: readonly string[]
  readonly scriptArgs: readonly string[]
  /** The install script this plugin was built with; nothing that was downloaded is run as a script. */
  readonly script: { readonly fileName: string; readonly text: string }
  /** The same install as the line a user types, the one omo.dev shows. */
  readonly manualCommand: string
}

/** Windows PowerShell where Windows installs it: a bare name would be looked up in the working directory first. */
function windowsPowerShell(environment: NodeJS.ProcessEnv): string {
  const systemRoot = Object.entries(environment).find(([key]) => key.toLowerCase() === "systemroot")?.[1]
  const root = systemRoot !== undefined && /^[A-Za-z]:[\\/]/.test(systemRoot) ? systemRoot : "C:\\Windows"
  return win32.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
}

/** The install script of get.omo.dev, on this plugin's channel: `beta` for a prerelease build, else the script's default. */
export function resolveNativeInstallPlan(
  isWindows: boolean,
  pluginVersion: string = getBundledVersion(),
  environment: NodeJS.ProcessEnv = process.env,
): NativeInstallPlan {
  const beta = isPrereleaseVersion(pluginVersion)
  const scriptArgs = beta ? ["beta"] : []
  if (isWindows)
    return {
      command: windowsPowerShell(environment),
      args: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File"],
      scriptArgs,
      script: { fileName: "install.ps1", text: installPs1 },
      manualCommand: beta ? `& ([scriptblock]::Create((irm ${SCRIPT_PS1}))) beta` : `irm ${SCRIPT_PS1} | iex`,
    }
  return {
    command: "bash",
    args: [],
    scriptArgs,
    script: { fileName: "install.sh", text: installSh },
    manualCommand: `curl -fsSL ${SCRIPT_SH} | bash${beta ? " -s -- beta" : ""}`,
  }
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
