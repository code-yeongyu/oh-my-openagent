import { execFileSync } from "node:child_process"
import { win32 } from "node:path"

/**
 * The OS account this process runs as, the one derivation every principal and every same-account comparison uses: the
 * POSIX uid, or on Windows (no uids) the user SID of the process token. A SID is a string and a uid a number, so the
 * two never compare equal, and two Windows accounts never share an identity.
 */
export type ProcessAccount = { readonly uid: number } | { readonly sid: string }

export type ProcessAccountSource = {
  readonly getuid: (() => number) | undefined
  readonly systemRoot: string | undefined
  readonly run: (file: string, args: readonly string[]) => string
}

const SID = /^S-1-5-\d+(?:-\d+)*$/

export const isSid = (value: unknown): value is string => typeof value === "string" && SID.test(value)

// `whoami /user /fo csv /nh` prints exactly one row for the current process token's user: "<domain>\<name>","<SID>".
// Anything else (more rows, another column count, a SID outside the NT authority) is not an answer.
export function parseWhoamiUserSid(output: string): string | undefined {
  const sid = /^"[^"\r\n]+","([^"\r\n]+)"$/.exec(output.trim())?.[1]
  return isSid(sid) ? sid : undefined
}

// By absolute path under %SystemRoot%\System32, never through PATH, so a whoami earlier on PATH is never run.
export const whoamiPath = (systemRoot: string | undefined): string | undefined =>
  systemRoot !== undefined && win32.isAbsolute(systemRoot)
    ? win32.join(systemRoot, "System32", "whoami.exe")
    : undefined

const NO_SID = "this process's account SID could not be read (whoami /user); without it there is no default principal"

export function readProcessAccount(source: ProcessAccountSource): ProcessAccount {
  if (source.getuid !== undefined) return { uid: source.getuid() }
  const whoami = whoamiPath(source.systemRoot)
  if (whoami === undefined) throw new TypeError(`${NO_SID}: SystemRoot is not an absolute path`)
  let sid: string | undefined
  try {
    sid = parseWhoamiUserSid(source.run(whoami, ["/user", "/fo", "csv", "/nh"]))
  } catch (cause) {
    throw new TypeError(NO_SID, { cause })
  }
  if (sid === undefined) throw new TypeError(NO_SID)
  return { sid }
}

const systemSource = (): ProcessAccountSource => ({
  getuid: process.getuid?.bind(process),
  systemRoot: process.env["SystemRoot"],
  run: (file, args) => execFileSync(file, args, { encoding: "utf8", windowsHide: true }),
})

let cached: ProcessAccount | undefined

/** This process's account, read once (the token's user does not change for the life of the process). */
export const processAccount = (): ProcessAccount => (cached ??= readProcessAccount(systemSource()))

export const accountId = (account: ProcessAccount): number | string => ("uid" in account ? account.uid : account.sid)

export const processAccountId = (): number | string => accountId(processAccount())
