/// <reference types="bun-types" />

import { parseSddl } from "../local-api/dacl.ts"
import { LocalApiError } from "../local-api/errors.ts"
import { ownerOnlySddl } from "./owner-only-sddl.ts"
import { aliasedDaclVerdict, type OwnerOnlyEntry, type OwnerOnlyVerified } from "./windows-dacl.ts"

// The owner-only pass in-process (#15784): the same SDDL the PowerShell pass sets (owner-only-sddl.ts), written with
// SetNamedSecurityInfoW and read back with GetNamedSecurityInfoW, through bun:ffi; no process start and no C# compile, so
// a pass takes milliseconds instead of the seconds a cold PowerShell spends. bun:ffi is loaded at runtime only, so a
// bundle run under node never reaches it. Every pointer Windows hands back stays a bigint, every buffer it allocates is
// freed with LocalFree in a finally (errors included), and a Win32 call that fails throws FfiCallError, on which the
// caller runs the PowerShell pass instead; a DACL that reads back other than exact throws insecure_state_dir.

/** A Win32 call failed: the pass is incomplete and the PowerShell pass runs it again. */
export class FfiCallError extends Error {}

const SE_FILE_OBJECT = 1
const OWNER = 0x1
const DACL = 0x4
const PROTECTED_DACL = 0x80000000
const SDDL_REVISION = 1
const TOKEN_QUERY = 0x8
const TOKEN_USER = 1
const SID_TYPE_UNKNOWN = 8
const p = "ptr" as const
const u32 = "u32" as const
const i32 = "i32" as const

const symbols = {
  advapi32: {
    GetNamedSecurityInfoW: { args: [p, u32, u32, p, p, p, p, p], returns: u32 },
    SetNamedSecurityInfoW: { args: [p, u32, u32, p, p, p, p], returns: u32 },
    ConvertSecurityDescriptorToStringSecurityDescriptorW: { args: [p, u32, u32, p, p], returns: i32 },
    ConvertStringSecurityDescriptorToSecurityDescriptorW: { args: [p, u32, p, p], returns: i32 },
    GetSecurityDescriptorOwner: { args: [p, p, p], returns: i32 },
    GetSecurityDescriptorDacl: { args: [p, p, p, p], returns: i32 },
    OpenProcessToken: { args: [p, u32, p], returns: i32 },
    GetTokenInformation: { args: [p, u32, p, u32, p], returns: i32 },
    ConvertSidToStringSidW: { args: [p, p], returns: i32 },
    LookupAccountSidW: { args: [p, p, p, p, p, p, p], returns: i32 },
  },
  kernel32: {
    LocalFree: { args: [p], returns: p },
    CloseHandle: { args: [p], returns: i32 },
    GetCurrentProcess: { args: [], returns: p },
    lstrlenW: { args: [p], returns: i32 },
    RtlMoveMemory: { args: [p, p, "u64"], returns: "void" },
  },
} as const

// The Win32 entry points as this module calls them. Declared here rather than taken from bun:ffi's types, so omo-ai's
// published declarations resolve without bun:ffi (the module itself is loaded only at runtime).
type Arg = bigint | number | ArrayBufferView | null
type Handle = bigint | number | null
interface Advapi {
  GetNamedSecurityInfoW(...args: Arg[]): number
  SetNamedSecurityInfoW(...args: Arg[]): number
  ConvertSecurityDescriptorToStringSecurityDescriptorW(...args: Arg[]): number
  ConvertStringSecurityDescriptorToSecurityDescriptorW(...args: Arg[]): number
  GetSecurityDescriptorOwner(...args: Arg[]): number
  GetSecurityDescriptorDacl(...args: Arg[]): number
  OpenProcessToken(...args: Arg[]): number
  GetTokenInformation(...args: Arg[]): number
  ConvertSidToStringSidW(...args: Arg[]): number
  LookupAccountSidW(...args: Arg[]): number
}
interface Kernel {
  LocalFree(memory: Arg): Handle
  CloseHandle(handle: Arg): number
  GetCurrentProcess(): Handle
  lstrlenW(text: Arg): number
  RtlMoveMemory(destination: Arg, source: Arg, length: Arg): void
}
export type WindowsSecurityApi = { readonly advapi: Advapi; readonly kernel: Kernel }

/** advapi32 and kernel32 through bun:ffi; undefined where bun:ffi or the libraries cannot load (node, other OSes). */
export const loadWindowsSecurityApi = async (): Promise<WindowsSecurityApi | undefined> => {
  if (process.platform !== "win32") return undefined
  try {
    const ffi = await import("bun:ffi")
    return {
      advapi: ffi.dlopen("advapi32.dll", symbols.advapi32).symbols,
      kernel: ffi.dlopen("kernel32.dll", symbols.kernel32).symbols,
    }
  } catch {
    return undefined
  }
}

const wide = (text: string): Buffer => Buffer.from(`${text}\0`, "utf16le")
const out = (): BigUint64Array => new BigUint64Array(1)
const at = (cell: BigUint64Array): bigint => cell[0] ?? 0n
const check = (ok: boolean, call: string): void => {
  if (!ok) throw new FfiCallError(`${call} failed`)
}

const readWide = (api: WindowsSecurityApi, address: bigint): string => {
  const length = api.kernel.lstrlenW(address)
  const copy = new Uint16Array(length)
  api.kernel.RtlMoveMemory(copy, address, BigInt(length * 2))
  return Buffer.from(copy.buffer).toString("utf16le")
}

const freeing = <T>(api: WindowsSecurityApi, cell: BigUint64Array, use: (address: bigint) => T): T => {
  try {
    return use(at(cell))
  } finally {
    if (at(cell) !== 0n) api.kernel.LocalFree(at(cell))
  }
}

const descriptorText = (api: WindowsSecurityApi, descriptor: bigint, info: number): string => {
  const text = out()
  check(
    api.advapi.ConvertSecurityDescriptorToStringSecurityDescriptorW(descriptor, SDDL_REVISION, info, text, null) !== 0,
    "ConvertSecurityDescriptorToStringSecurityDescriptorW",
  )
  return freeing(api, text, (address) => readWide(api, address))
}

const withDescriptor = <T>(api: WindowsSecurityApi, sddl: string, use: (descriptor: bigint) => T): T => {
  const descriptor = out()
  check(
    api.advapi.ConvertStringSecurityDescriptorToSecurityDescriptorW(wide(sddl), SDDL_REVISION, descriptor, null) !== 0,
    "ConvertStringSecurityDescriptorToSecurityDescriptorW",
  )
  return freeing(api, descriptor, use)
}

/** The process's own user: its SID, and its DOMAIN\user name. */
export const ffiCurrentUser = (api: WindowsSecurityApi): OwnerOnlyVerified => {
  const token = out()
  check(api.advapi.OpenProcessToken(api.kernel.GetCurrentProcess(), TOKEN_QUERY, token) !== 0, "OpenProcessToken")
  try {
    const needed = new Uint32Array(1)
    api.advapi.GetTokenInformation(at(token), TOKEN_USER, null, 0, needed)
    const user = new BigUint64Array(Math.ceil((needed[0] ?? 0) / 8) + 1)
    check(
      api.advapi.GetTokenInformation(at(token), TOKEN_USER, user, user.byteLength, needed) !== 0,
      "GetTokenInformation",
    )
    const sidAddress = user[0] ?? 0n
    const text = out()
    check(api.advapi.ConvertSidToStringSidW(sidAddress, text) !== 0, "ConvertSidToStringSidW")
    const sid = freeing(api, text, (address) => readWide(api, address))
    const name = new Uint16Array(256)
    const domain = new Uint16Array(256)
    const nameLength = new Uint32Array([name.length])
    const domainLength = new Uint32Array([domain.length])
    const use = new Uint32Array([SID_TYPE_UNKNOWN])
    check(
      api.advapi.LookupAccountSidW(null, sidAddress, name, nameLength, domain, domainLength, use) !== 0,
      "LookupAccountSidW",
    )
    const decode = (chars: Uint16Array, length: number): string =>
      Buffer.from(chars.buffer, 0, length * 2).toString("utf16le")
    return { sid, account: `${decode(domain, domainLength[0] ?? 0)}\\${decode(name, nameLength[0] ?? 0)}` }
  } finally {
    api.kernel.CloseHandle(at(token))
  }
}

/** The token Windows writes for `sid` in SDDL on this machine: an alias such as "LA", or the SID itself. */
export const ffiSidToken = (api: WindowsSecurityApi, sid: string): string =>
  withDescriptor(api, `O:${sid}`, (descriptor) => descriptorText(api, descriptor, OWNER)).replace(/^O:/, "")

/** The raw owner and DACL of `path` as SDDL, straight from Win32. */
export const ffiReadSddl = (api: WindowsSecurityApi, path: string): string => {
  const descriptor = out()
  const status = api.advapi.GetNamedSecurityInfoW(
    wide(path),
    SE_FILE_OBJECT,
    OWNER | DACL,
    null,
    null,
    null,
    null,
    descriptor,
  )
  check(status === 0, `GetNamedSecurityInfoW (${status})`)
  return freeing(api, descriptor, (address) => descriptorText(api, address, OWNER | DACL))
}

/** Sets `path`'s owner and protected DACL from `sddl` (the owner-only SDDL). */
export const ffiApplySddl = (api: WindowsSecurityApi, path: string, sddl: string): void =>
  withDescriptor(api, sddl, (descriptor) => {
    const owner = out()
    const dacl = out()
    const flag = new Int32Array(1)
    const present = new Int32Array(1)
    check(api.advapi.GetSecurityDescriptorOwner(descriptor, owner, flag) !== 0, "GetSecurityDescriptorOwner")
    check(api.advapi.GetSecurityDescriptorDacl(descriptor, present, dacl, flag) !== 0, "GetSecurityDescriptorDacl")
    const info = (OWNER | DACL | PROTECTED_DACL) >>> 0
    const status = api.advapi.SetNamedSecurityInfoW(wide(path), SE_FILE_OBJECT, info, at(owner), null, at(dacl), null)
    check(status === 0, `SetNamedSecurityInfoW (${status})`)
  })

/**
 * The owner-only pass in-process: every entry gets the shared SDDL for this user, then every entry is read back and must
 * be exactly that (aliasedDaclVerdict, as the PowerShell pass judges it). Throws FfiCallError when a Win32 call fails and
 * insecure_state_dir when a DACL is not exact.
 */
export const ffiOwnerOnlyPass = (api: WindowsSecurityApi, entries: readonly OwnerOnlyEntry[]): OwnerOnlyVerified => {
  const user = ffiCurrentUser(api)
  for (const entry of entries) ffiApplySddl(api, entry.path, ownerOnlySddl(user.sid, entry.kind))
  const alias = ffiSidToken(api, user.sid)
  for (const entry of entries) {
    const dacl = parseSddl(ffiReadSddl(api, entry.path))
    if (dacl === undefined || !aliasedDaclVerdict(dacl, user.sid, entry.kind, alias))
      throw new LocalApiError("insecure_state_dir", "the DACL is not exactly one ACE for the user", {
        insecure_cause: "dacl_not_exact",
      })
  }
  return user
}
