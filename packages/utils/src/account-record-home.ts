import { execFileSync } from "node:child_process"
import { readFileSync, statSync } from "node:fs"
import { userInfo } from "node:os"
import { posix, win32 } from "node:path"

/** What the OS says about the user running this process; tests pass their own (#12978). */
export interface PlatformFacts {
  readonly platform: NodeJS.Platform
  readonly uid: number | undefined
  readonly env: Readonly<Record<string, string | undefined>>
  readonly readFile: (path: string) => string
  readonly isFile: (path: string) => boolean
  /** Always called with an absolute executable path, never a bare name a search could resolve. */
  readonly run: (command: string, args: readonly string[]) => string
}

/**
 * The OS user record's home, independent of $HOME and %USERPROFILE%. Bun's homedir() and userInfo() both answer
 * $HOME/%USERPROFILE%, so a process started with a scratch HOME cannot learn the account's real home from them.
 */
export function userRecordHome(facts: PlatformFacts): string | undefined {
  try {
    if (facts.platform === "linux") return passwdHome(facts)
    if (facts.platform === "darwin") return darwinHome(facts)
    if (facts.platform === "win32") return windowsProfile(facts)
    return undefined
  } catch {
    // No record to read (a minimal container without a passwd file, a missing tool): $HOME is the only home left.
    return undefined
  }
}

function passwdHome(facts: PlatformFacts): string | undefined {
  if (facts.uid === undefined) return undefined
  const uid = String(facts.uid)
  const home = facts
    .readFile("/etc/passwd")
    .split("\n")
    .map((line) => line.split(":"))
    .find((fields) => fields[2] === uid)?.[5]
  return home !== undefined && posix.isAbsolute(home) ? home : undefined
}

// `id -P` prints the real uid's record in master.passwd form (name:password:uid:gid:class:change:expire:gecos:home:shell),
// looked up through Open Directory, never from $HOME.
function darwinHome(facts: PlatformFacts): string | undefined {
  const fields = facts.run("/usr/bin/id", ["-P"]).trim().split(":")
  const home = fields[8]
  if (facts.uid !== undefined && fields[2] !== String(facts.uid)) return undefined
  return home !== undefined && posix.isAbsolute(home) ? home : undefined
}

// The profile directory the registry records for the token's SID; %USERPROFILE% only defaults to it.
function windowsProfile(facts: PlatformFacts): string | undefined {
  const whoami = system32Tool(facts, "whoami.exe")
  const reg = system32Tool(facts, "reg.exe")
  if (whoami === undefined || reg === undefined) return undefined
  const sid = /S-1-[0-9-]+/.exec(facts.run(whoami, ["/user", "/fo", "csv", "/nh"]))?.[0]
  if (sid === undefined) return undefined
  const key = `HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\ProfileList\\${sid}`
  const value = /ProfileImagePath\s+REG_(?:EXPAND_)?SZ\s+(.+)/
    .exec(facts.run(reg, ["query", key, "/v", "ProfileImagePath"]))?.[1]
    ?.trim()
  const home = value?.replace(/%([^%]+)%/g, (whole, name: string) => facts.env[name] ?? whole)
  return home !== undefined && !home.includes("%") && win32.isAbsolute(home) ? home : undefined
}

// Windows searches the current directory before PATH for a bare command name, so `whoami` or `reg` would run a
// whoami.exe or reg.exe planted in the repository omo starts in. Only the copy in %SystemRoot%\System32 runs, and only
// when SystemRoot is a drive-absolute path without `..` and the tool exists there; otherwise there is no lookup.
function system32Tool(facts: PlatformFacts, name: "whoami.exe" | "reg.exe"): string | undefined {
  const root = facts.env.SystemRoot
  if (root === undefined || !/^[A-Za-z]:[\\/]/.test(root) || root.split(/[\\/]/).includes("..")) return undefined
  const tool = win32.join(root, "System32", name)
  return facts.isFile(tool) ? tool : undefined
}

export const systemPlatformFacts: PlatformFacts = {
  platform: process.platform,
  uid: process.getuid?.(),
  env: process.env,
  readFile: (path) => readFileSync(path, "utf8"),
  isFile: (path) => statSync(path, { throwIfNoEntry: false })?.isFile() ?? false,
  run: (command, args) =>
    execFileSync(command, args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5_000,
      windowsHide: true,
    }),
}

let recordHomeDir: string | undefined

/**
 * The account's own home for bounding upward walks (project config discovery): the OS user record's home, read once
 * per process, else userInfo().homedir. Never $HOME alone, so a run with a scratch HOME stops at the real account home
 * instead of walking into its `.omo` as a project layer.
 */
export function accountRecordHomeDir(): string {
  recordHomeDir ??= userRecordHome(systemPlatformFacts) ?? userInfo().homedir
  return recordHomeDir
}
