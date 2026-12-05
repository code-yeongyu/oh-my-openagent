import { fstatSync } from "node:fs"

import type { DarwinNative } from "./darwin"

// Request sizes from <sys/proc_info.h>: struct proc_bsdinfo and struct vnode_fdinfowithpath.
const BSDINFO_SIZE = 136
const SHORTINFO_SIZE = 64
const PROC_PIDT_SHORTBSDINFO = 13
// struct kinfo_proc from sysctl({CTL_KERN, KERN_PROC, KERN_PROC_PID, pid}); p_starttime is its first field.
const KINFO_PROC_SIZE = 648
const VNODE_PATH_INFO_SIZE = 1200
const PROC_PIDTBSDINFO = 3
const PROC_PIDLISTFDS = 1
const PROC_PIDFDVNODEPATHINFO = 2
const PROX_FDTYPE_VNODE = 1
const UTF8 = 0x08000100
const kCFNumberSInt32Type = 3
const kSecCSSigningInformation = 2

/** The real native layer, bound through bun:ffi. It is only called on macOS. */
export async function darwinNative(): Promise<DarwinNative> {
  const { dlopen, FFIType, ptr } = await import("bun:ffi")
  const libSystem = dlopen("/usr/lib/libSystem.B.dylib", {
    proc_pidinfo: { args: [FFIType.i32, FFIType.i32, FFIType.u64, FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
    proc_pidfdinfo: { args: [FFIType.i32, FFIType.i32, FFIType.i32, FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
    proc_listallpids: { args: [FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
    getsid: { args: [FFIType.i32], returns: FFIType.i32 },
    dlsym: { args: [FFIType.u64, FFIType.ptr], returns: FFIType.u64 },
    sysctl: {
      args: [FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr, FFIType.u64, FFIType.u64],
      returns: FFIType.i32,
    },
  })
  const cf = dlopen("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation", {
    CFStringCreateWithCString: { args: [FFIType.u64, FFIType.ptr, FFIType.u32], returns: FFIType.u64 },
    CFStringGetCString: { args: [FFIType.u64, FFIType.ptr, FFIType.i64, FFIType.u32], returns: FFIType.bool },
    CFNumberCreate: { args: [FFIType.u64, FFIType.i64, FFIType.ptr], returns: FFIType.u64 },
    CFDictionaryCreate: {
      args: [FFIType.u64, FFIType.ptr, FFIType.ptr, FFIType.i64, FFIType.u64, FFIType.u64],
      returns: FFIType.u64,
    },
    CFDictionaryGetValue: { args: [FFIType.u64, FFIType.u64], returns: FFIType.u64 },
    CFRelease: { args: [FFIType.u64], returns: FFIType.void },
  })
  const sec = dlopen("/System/Library/Frameworks/Security.framework/Security", {
    SecCodeCopyGuestWithAttributes: {
      args: [FFIType.u64, FFIType.u64, FFIType.u32, FFIType.ptr],
      returns: FFIType.i32,
    },
    SecCodeCheckValidity: { args: [FFIType.u64, FFIType.u32, FFIType.u64], returns: FFIType.i32 },
    SecCodeCopySigningInformation: { args: [FFIType.u64, FFIType.u32, FFIType.ptr], returns: FFIType.i32 },
    SecRequirementCreateWithString: { args: [FFIType.u64, FFIType.u32, FFIType.ptr], returns: FFIType.i32 },
  })
  const cString = (text: string) => new TextEncoder().encode(`${text}\0`)
  const cfString = (text: string) => BigInt(cf.symbols.CFStringCreateWithCString(0n, ptr(cString(text)), UTF8))
  // The CF-type callbacks make the dictionary compare keys with CFEqual, so Security finds its own kSecGuestAttributePid.
  const RTLD_DEFAULT = 0xfffffffffffffffen
  const keyCallbacks = BigInt(libSystem.symbols.dlsym(RTLD_DEFAULT, ptr(cString("kCFTypeDictionaryKeyCallBacks"))))
  const valueCallbacks = BigInt(libSystem.symbols.dlsym(RTLD_DEFAULT, ptr(cString("kCFTypeDictionaryValueCallBacks"))))
  const keys = { pid: cfString("pid"), team: cfString("teamid"), identifier: cfString("identifier") }
  const appleAnchor = (() => {
    const text = cfString("anchor apple")
    const out = new BigUint64Array(1)
    const created = sec.symbols.SecRequirementCreateWithString(text, 0, ptr(out))
    cf.symbols.CFRelease(text)
    return created === 0 ? (out[0] ?? 0n) : 0n
  })()
  const readString = (value: bigint): string | null => {
    if (value === 0n) return null
    const buffer = new Uint8Array(512)
    if (!cf.symbols.CFStringGetCString(value, ptr(buffer), buffer.length, UTF8)) return null
    const end = buffer.indexOf(0)
    return new TextDecoder().decode(buffer.subarray(0, end === -1 ? buffer.length : end))
  }
  const pidInfo = (pid: number, flavor: number, size: number): Uint8Array | null => {
    const buffer = new Uint8Array(size)
    return libSystem.symbols.proc_pidinfo(pid, flavor, 0n, ptr(buffer), size) === size ? buffer : null
  }
  return {
    pid: process.pid,
    bsdInfo: (pid) => pidInfo(pid, PROC_PIDTBSDINFO, BSDINFO_SIZE),
    shortInfo: (pid) => pidInfo(pid, PROC_PIDT_SHORTBSDINFO, SHORTINFO_SIZE),
    startTime: (pid) => {
      const mib = new Int32Array([1, 14, 1, pid])
      const buffer = new Uint8Array(KINFO_PROC_SIZE)
      const length = new BigUint64Array([BigInt(KINFO_PROC_SIZE)])
      if (
        libSystem.symbols.sysctl(ptr(mib), 4, ptr(buffer), ptr(length), 0n, 0n) !== 0 ||
        length[0] !== BigInt(KINFO_PROC_SIZE)
      )
        return null
      const view = new DataView(buffer.buffer)
      return `darwin-start:${view.getBigInt64(0, true)}.${view.getInt32(8, true)}`
    },
    sessionId: (pid) => {
      const sid = libSystem.symbols.getsid(pid)
      return sid < 0 ? null : sid
    },
    descriptorDevice: (fd) => {
      try {
        const entry = fstatSync(fd)
        return entry.isCharacterDevice() ? Number(entry.rdev) >>> 0 : null
      } catch (error) {
        if (error instanceof Error) return null
        throw error
      }
    },
    listPids: () => {
      const buffer = new Int32Array(16_384)
      const count = libSystem.symbols.proc_listallpids(ptr(buffer), buffer.byteLength)
      return count <= 0 ? null : [...buffer.subarray(0, count)].filter((pid) => pid > 0)
    },
    vnodeDescriptors: (pid) => {
      const buffer = new Uint8Array(8 * 4096)
      const size = libSystem.symbols.proc_pidinfo(pid, PROC_PIDLISTFDS, 0n, ptr(buffer), buffer.byteLength)
      if (size <= 0) return null
      const view = new DataView(buffer.buffer, 0, size)
      const fds: number[] = []
      for (let offset = 0; offset + 8 <= size; offset += 8)
        if (view.getUint32(offset + 4, true) === PROX_FDTYPE_VNODE) fds.push(view.getInt32(offset, true))
      return fds
    },
    vnodePathInfo: (pid, fd) => {
      const buffer = new Uint8Array(VNODE_PATH_INFO_SIZE)
      const size = libSystem.symbols.proc_pidfdinfo(pid, fd, PROC_PIDFDVNODEPATHINFO, ptr(buffer), VNODE_PATH_INFO_SIZE)
      return size === VNODE_PATH_INFO_SIZE ? buffer : null
    },
    signature: (pid) => {
      const pidValue = new Int32Array([pid])
      const number = BigInt(cf.symbols.CFNumberCreate(0n, kCFNumberSInt32Type, ptr(pidValue)))
      const attributes = BigInt(
        cf.symbols.CFDictionaryCreate(
          0n,
          ptr(new BigUint64Array([keys.pid])),
          ptr(new BigUint64Array([number])),
          1,
          keyCallbacks,
          valueCallbacks,
        ),
      )
      const codeOut = new BigUint64Array(1)
      const infoOut = new BigUint64Array(1)
      try {
        if (sec.symbols.SecCodeCopyGuestWithAttributes(0n, attributes, 0, ptr(codeOut)) !== 0 || codeOut[0] === 0n)
          return null
        const code = codeOut[0] ?? 0n
        const verified = sec.symbols.SecCodeCheckValidity(code, 0, 0n) === 0
        if (sec.symbols.SecCodeCopySigningInformation(code, kSecCSSigningInformation, ptr(infoOut)) !== 0) return null
        const info = infoOut[0] ?? 0n
        const team = readString(BigInt(cf.symbols.CFDictionaryGetValue(info, keys.team)))
        const bundle = readString(BigInt(cf.symbols.CFDictionaryGetValue(info, keys.identifier)))
        if (bundle === null) return null
        const appleAnchored = appleAnchor !== 0n && sec.symbols.SecCodeCheckValidity(code, 0, appleAnchor) === 0
        return { team_id: team, bundle_id: bundle, verified, apple_anchored: appleAnchored }
      } finally {
        for (const owned of [infoOut[0], codeOut[0], attributes, number])
          if (owned !== undefined && owned !== 0n) cf.symbols.CFRelease(owned)
      }
    },
  }
}
