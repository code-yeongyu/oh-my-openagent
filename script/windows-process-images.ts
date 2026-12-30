// script/windows-process-images.ts
// The executable path of every live Windows process, read in-process through kernel32 with bun:ffi (#16659). The
// earlier lister started a cold Windows PowerShell for one Win32_Process query: the query is ~20 ms, but the process
// start and first WMI connection grew with runner load until no fixed bound held. Here K32EnumProcesses gives the
// ids and QueryFullProcessImageNameW (PROCESS_QUERY_LIMITED_INFORMATION) each long-form, on-disk-case path, in a few
// milliseconds with no process start. A process that refuses that handle is left out, as WMI leaves it null.

import { dlopen } from "bun:ffi"

const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
const MAX_IMAGE_PATH_CHARS = 32_768
const p = "ptr" as const
const u32 = "u32" as const
const i32 = "i32" as const

function loadKernel32() {
  return dlopen("kernel32.dll", {
    K32EnumProcesses: { args: [p, u32, p], returns: i32 },
    OpenProcess: { args: [u32, i32, u32], returns: p },
    QueryFullProcessImageNameW: { args: [p, u32, p, p], returns: i32 },
    CloseHandle: { args: [p], returns: i32 },
  }).symbols
}

type Kernel32 = ReturnType<typeof loadKernel32>
let kernel32: Kernel32 | undefined

function processIds(api: Kernel32): Uint32Array {
  const written = new Uint32Array(1)
  for (let capacity = 1024; ; capacity *= 2) {
    const ids = new Uint32Array(capacity)
    if (api.K32EnumProcesses(ids, ids.byteLength, written) === 0) throw new Error("K32EnumProcesses failed")
    // A full buffer may have been cut short: K32EnumProcesses cannot report how many ids did not fit.
    if ((written[0] ?? 0) < ids.byteLength) return ids.subarray(0, (written[0] ?? 0) / ids.BYTES_PER_ELEMENT)
  }
}

/** Executable path of every process the caller may query; throws when kernel32 cannot be loaded or enumerated. */
export function listWindowsProcessImages(): string[] {
  kernel32 ??= loadKernel32()
  const api = kernel32
  const path = new Uint16Array(MAX_IMAGE_PATH_CHARS)
  const length = new Uint32Array(1)
  const images: string[] = []
  for (const id of processIds(api)) {
    const handle = api.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, id)
    if (handle === null) continue
    try {
      length[0] = path.length
      if (api.QueryFullProcessImageNameW(handle, 0, path, length) !== 0)
        images.push(Buffer.from(path.buffer, 0, (length[0] ?? 0) * path.BYTES_PER_ELEMENT).toString("utf16le"))
    } finally {
      api.CloseHandle(handle)
    }
  }
  return images
}
