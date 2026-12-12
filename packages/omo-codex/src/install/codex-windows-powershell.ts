import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { isPlainRecord } from "./codex-cache-fs"
import type { CodexInstallPlatform } from "./types"

// Every shipped commandWindows starts with Windows PowerShell 5.1 by absolute path at the default system root, never a
// bare `powershell` that a powershell.exe planted in the hook's working directory (an opened repository) or earlier on
// PATH would satisfy. The path stays unquoted: under a PowerShell -Command host shell a leading quoted string is an
// expression, not a call, so only a root without spaces or shell metacharacters may be written into the line.
export const SHIPPED_WINDOWS_POWERSHELL = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"
const PLAIN_WINDOWS_ROOT = /^[A-Za-z]:(?:\\[A-Za-z0-9_.-]+)+$/

export function windowsPowerShellPath(env: NodeJS.ProcessEnv): string {
  for (const name of ["systemroot", "windir"]) {
    const value = Object.entries(env)
      .find(([key]) => key.toLowerCase() === name)?.[1]
      ?.replace(/\\+$/, "")
    if (value !== undefined && PLAIN_WINDOWS_ROOT.test(value)) {
      return `${value}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`
    }
  }
  return SHIPPED_WINDOWS_POWERSHELL
}

export async function pinWindowsPowerShellInHooks(input: {
  readonly env: NodeJS.ProcessEnv
  readonly platform: CodexInstallPlatform
  readonly pluginRoot: string
}): Promise<void> {
  if (input.platform !== "win32") return
  const powershell = windowsPowerShellPath(input.env)
  if (powershell.toLowerCase() === SHIPPED_WINDOWS_POWERSHELL.toLowerCase()) return

  const manifest: unknown = JSON.parse(await readFile(join(input.pluginRoot, ".codex-plugin", "plugin.json"), "utf8"))
  if (!isPlainRecord(manifest)) return
  const hookPaths =
    typeof manifest.hooks === "string" ? [manifest.hooks] : Array.isArray(manifest.hooks) ? manifest.hooks : []
  for (const hookPath of hookPaths) {
    if (typeof hookPath !== "string") continue
    const path = join(input.pluginRoot, hookPath)
    const hooks: unknown = JSON.parse(await readFile(path, "utf8"))
    if (rerootLaunchers(hooks, powershell)) await writeFile(path, `${JSON.stringify(hooks, null, "\t")}\n`)
  }
}

function rerootLaunchers(value: unknown, powershell: string): boolean {
  if (Array.isArray(value)) return value.map((entry) => rerootLaunchers(entry, powershell)).includes(true)
  if (!isPlainRecord(value)) return false
  let changed = false
  const line = value.commandWindows
  if (value.type === "command" && typeof line === "string" && line.startsWith(`${SHIPPED_WINDOWS_POWERSHELL} `)) {
    value.commandWindows = `${powershell}${line.slice(SHIPPED_WINDOWS_POWERSHELL.length)}`
    changed = true
  }
  for (const entry of Object.values(value)) changed = rerootLaunchers(entry, powershell) || changed
  return changed
}
