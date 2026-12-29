import { win32 } from "node:path"

const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
const SYNCHRONIZE = 0x100000
const WAIT_TIMEOUT = 258

type Handle = import("bun:ffi").Pointer | bigint
type ImageApi = {
  OpenProcess(access: number, inherit: number, pid: number): Handle | null
  QueryFullProcessImageNameW(handle: Handle, flags: number, path: Uint16Array, size: Uint32Array): number
  WaitForSingleObject(handle: Handle, milliseconds: number): number
  CloseHandle(handle: Handle): number
}

async function loadImageApi(): Promise<ImageApi | null> {
  try {
    const { dlopen, FFIType } = await import("bun:ffi")
    const { ptr, i32, u32 } = FFIType
    return dlopen("kernel32.dll", {
      OpenProcess: { args: [u32, i32, u32], returns: ptr },
      QueryFullProcessImageNameW: { args: [ptr, u32, ptr, ptr], returns: i32 },
      WaitForSingleObject: { args: [ptr, u32], returns: u32 },
      CloseHandle: { args: [ptr], returns: i32 },
    }).symbols
  } catch {
    return null
  }
}

let imageApi: Promise<ImageApi | null> | undefined

// Only the library is cached. Check the same handle after reading the image: even a terminated
// process may still have a readable image, and reopening by PID could identify a different process.
export function liveImageName(api: ImageApi, pid: number): string | null {
  const handle = api.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, 0, pid)
  if (!handle) return null
  try {
    const path = new Uint16Array(32_768)
    const size = new Uint32Array([path.length])
    if (!api.QueryFullProcessImageNameW(handle, 0, path, size)) return null
    const count = size[0] ?? 0
    if (count === 0 || count >= path.length || api.WaitForSingleObject(handle, 0) !== WAIT_TIMEOUT) return null
    return win32.basename(Buffer.from(path.buffer, 0, count * 2).toString("utf16le")) || null
  } finally {
    api.CloseHandle(handle)
  }
}

/** Only an unavailable native API returns undefined. Do not re-query an exited process by PID. */
export async function readNativeImageName(pid: number): Promise<string | null | undefined> {
  if (!Number.isInteger(pid) || pid <= 0 || pid > 0xffffffff) return null
  imageApi ??= loadImageApi()
  const api = await imageApi
  return api === null ? undefined : liveImageName(api, pid)
}
