// Win32 executable resolution for every process memory-core starts (#12146). Windows searches the
// working directory before PATH (Bun's which_for_spawn, libuv's search_path, cmd.exe), and memory git
// runs with the memory repository as its working directory, so a file named git.cmd / git.exe there ran
// instead of git: as the user, on every memory operation, and a git.cmd that calls itself hangs the
// cycle that spawned it (#15784). This resolver reads only fully qualified PATH directories and never the
// working directory, so callers hand Windows an absolute path and no search happens anywhere.

import { win32 } from "node:path"

import { statSync } from "../fs/resilient"

/** Whether `path` names a regular file; injected by tests that model a Windows filesystem on any OS. */
export type IsFile = (path: string) => boolean

const isFileOnDisk: IsFile = (path) => {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

// Bun's which_win order, which is what the direct spawn path already used for PATH: .exe, .cmd and .bat in
// every directory first, then .com in every directory.
const FIRST_PASS = [".exe", ".cmd", ".bat"] as const
const LAST_PASS = [".com"] as const

const DRIVE_ABSOLUTE = /^[A-Za-z]:[\\/]/
const UNC = /^[\\/]{2}[^\\/]+[\\/][^\\/]+/

/** A PATH entry Windows would not resolve against the working directory: `X:\...` or `\\server\share\...`. */
export function isFullyQualifiedWin32(path: string): boolean {
  return DRIVE_ABSOLUTE.test(path) || UNC.test(path)
}

/** The environment's PATH value, matched case-insensitively as Windows does. */
export function win32PathValue(environment: NodeJS.ProcessEnv): string {
  for (const [key, value] of Object.entries(environment)) if (key.toLowerCase() === "path") return value ?? ""
  return ""
}

/**
 * PATH split on `;` with libuv's quote stripping; empty entries and every entry that is not fully qualified
 * (`.`, `bin`, `C:bin`, `\Git\cmd`) are dropped, because each of those is a lookup relative to the working
 * directory, the very search this module exists to avoid.
 */
export function fullyQualifiedPathEntries(pathValue: string): string[] {
  return pathValue
    .split(";")
    .map((entry) => entry.replaceAll('"', "").trim())
    .filter((entry) => entry.length > 0 && isFullyQualifiedWin32(entry))
}

/**
 * The absolute path of `name` from PATH only, or null. A name that already carries a directory is taken as
 * that exact file when it is fully qualified, and refused otherwise. The working directory is never read,
 * whatever NoDefaultCurrentDirectoryInExePath says.
 */
export function resolveWin32Executable(
  name: string,
  environment: NodeJS.ProcessEnv,
  isFile: IsFile = isFileOnDisk,
): string | null {
  if (/[\\/]/.test(name)) return isFullyQualifiedWin32(name) && isFile(name) ? name : null
  const directories = fullyQualifiedPathEntries(win32PathValue(environment))
  const hasExtension = win32.extname(name) !== ""
  for (const extensions of hasExtension ? [[""] as const] : [FIRST_PASS, LAST_PASS]) {
    for (const directory of directories) {
      for (const extension of extensions) {
        const candidate = win32.join(directory, name + extension)
        if (isFile(candidate)) return candidate
      }
    }
  }
  return null
}

/** A batch wrapper, which Windows only runs through cmd.exe. */
export function isWin32BatchFile(path: string): boolean {
  const extension = win32.extname(path).toLowerCase()
  return extension === ".cmd" || extension === ".bat"
}

// The Windows tools memory-core starts, where Windows itself installs them under %SystemRoot%.
const SYSTEM_TOOLS: Readonly<Record<string, readonly string[]>> = {
  reg: ["System32", "reg.exe"],
  taskkill: ["System32", "taskkill.exe"],
  "powershell.exe": ["System32", "WindowsPowerShell", "v1.0", "powershell.exe"],
  powershell: ["System32", "WindowsPowerShell", "v1.0", "powershell.exe"],
}

/**
 * The program to start for an OS tool (reg, powershell, taskkill): the bare name off Windows; on Windows its
 * absolute path under %SystemRoot%, or null without a fully qualified SystemRoot. Never a bare name, which Windows
 * would look up in the working directory first, the user's project for these callers (#12146 S5-S8).
 */
export function systemCommand(
  name: string,
  environment: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | null {
  if (platform !== "win32") return name
  const parts = SYSTEM_TOOLS[name]
  const systemRoot = Object.entries(environment)
    .find(([key]) => key.toLowerCase() === "systemroot")?.[1]
    ?.trim()
  if (parts === undefined || systemRoot === undefined || !isFullyQualifiedWin32(systemRoot)) return null
  return win32.join(systemRoot, ...parts)
}
