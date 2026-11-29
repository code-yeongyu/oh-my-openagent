import { execFileSync } from "node:child_process"

/**
 * The OS account this process runs as, the one derivation every principal and every same-account comparison uses: the
 * POSIX uid, or on Windows (no uids) the user SID of the process token. A SID is a string and a uid a number, so the
 * two never compare equal, and two Windows accounts never share an identity.
 */
export type ProcessAccount = { readonly uid: number } | { readonly sid: string }

export type ProcessAccountSource = {
  readonly getuid: (() => number) | undefined
  readonly readTokenUserSid: () => string
}

const SID = /^S-1-\d+(?:-\d+)+$/

export const isSid = (value: unknown): value is string => typeof value === "string" && SID.test(value)

// `whoami /user /fo csv /nh` prints one row for the current process token's user: "<domain>\<name>","<SID>".
export function parseWhoamiUserSid(output: string): string | undefined {
  const sid = /"([^"]*)"\s*$/.exec(output.trim())?.[1]
  return isSid(sid) ? sid : undefined
}

const whoamiSid = (): string =>
  execFileSync("whoami", ["/user", "/fo", "csv", "/nh"], { encoding: "utf8", windowsHide: true })

const NO_SID = "this process's account SID could not be read (whoami /user); without it there is no default principal"

const systemSource: ProcessAccountSource = {
  getuid: process.getuid?.bind(process),
  readTokenUserSid: whoamiSid,
}

export function readProcessAccount(source: ProcessAccountSource): ProcessAccount {
  if (source.getuid !== undefined) return { uid: source.getuid() }
  let sid: string | undefined
  try {
    sid = parseWhoamiUserSid(source.readTokenUserSid())
  } catch (cause) {
    throw new TypeError(NO_SID, { cause })
  }
  if (sid === undefined) throw new TypeError(NO_SID)
  return { sid }
}

let cached: ProcessAccount | undefined

/** This process's account, read once (the token's user does not change for the life of the process). */
export const processAccount = (): ProcessAccount => (cached ??= readProcessAccount(systemSource))

export const accountId = (account: ProcessAccount): number | string => ("uid" in account ? account.uid : account.sid)

export const processAccountId = (): number | string => accountId(processAccount())
