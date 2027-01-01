import { existsSync } from "node:fs"
import { win32 } from "node:path"
import { canonicalAgentDir } from "./agent-dir.js"

/**
 * On Windows without Git for Windows the engine uses the shell omo ships. Decided once, before an engine starts, and
 * inherited by every process it starts. What the person chose, by environment or by `shellPath`, stays as it is; so
 * does everything when the shipped shell can't be used, because then the engine needs its own search.
 */
export async function useShippedShell(loadEngine, options = {}) {
  const { env = process.env, platform = process.platform, isFile = existsSync } = options
  if (platform !== "win32" || env.SENPI_WINDOWS_SHELL || env.SENPI_GIT_BASH_PATH) return
  const programs = [env.ProgramFiles, env["ProgramFiles(x86)"]].filter(Boolean)
  if (programs.some((root) => isFile(win32.join(root, "Git", "bin", "bash.exe")))) return
  const { SettingsManager, locateBundledWindowsShell } = await loadEngine()
  if (SettingsManager.create(options.cwd ?? process.cwd(), canonicalAgentDir(env)).getShellPath()) return
  if ((await locateBundledWindowsShell()).kind === "found") env.SENPI_WINDOWS_SHELL = "bundled"
}
