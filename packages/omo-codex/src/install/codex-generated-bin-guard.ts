import { userHomeDir } from "@oh-my-opencode/utils/home-directory"
import { open, readFile, realpath } from "node:fs/promises"
import { join, resolve } from "node:path"
import { hasCommandShimHeader } from "./codex-cache-command-shim"
import { isNodeErrorWithCode, isPlainRecord } from "./codex-cache-fs"
import { hasRuntimeWrapperHeader } from "./codex-cache-runtime-wrapper"

// Generated wrappers and shims are a few KiB of text with their marker on line 2, so this prefix always holds
// their header. Reading only the prefix keeps a standalone omo binary (~260 MB) out of memory.
const HEADER_READ_BYTES = 4096

// ELF, Mach-O (32/64-bit, both byte orders), universal Mach-O, and PE. The standalone omo binary bundles the
// installer, so its payload carries the marker strings; a native executable is never a generated file.
const NATIVE_EXECUTABLE_MAGICS: readonly (readonly number[])[] = [
  [0x7f, 0x45, 0x4c, 0x46],
  [0xfe, 0xed, 0xfa, 0xce],
  [0xfe, 0xed, 0xfa, 0xcf],
  [0xce, 0xfa, 0xed, 0xfe],
  [0xcf, 0xfa, 0xed, 0xfe],
  [0xca, 0xfe, 0xba, 0xbe],
  [0xbe, 0xba, 0xfe, 0xca],
  [0x4d, 0x5a],
]

export function hasNativeExecutableMagic(bytes: Uint8Array): boolean {
  return NATIVE_EXECUTABLE_MAGICS.some((magic) => magic.every((byte, index) => bytes[index] === byte))
}

export async function isGeneratedRuntimeWrapperFile(path: string): Promise<boolean> {
  const header = await readGeneratedFileHeader(path)
  return header !== null && hasRuntimeWrapperHeader(header)
}

export async function isGeneratedCommandShimFile(path: string): Promise<boolean> {
  const header = await readGeneratedFileHeader(path)
  return header !== null && hasCommandShimHeader(header)
}

// Returns the file's text prefix, or null when it cannot be a generated file: a native executable, a directory,
// or the path the standalone omo installer recorded as its own launcher. Follows symlinks.
async function readGeneratedFileHeader(path: string): Promise<string | null> {
  if (await isNativeInstallTarget(path)) return null
  const handle = await open(path, "r")
  try {
    const buffer = Buffer.alloc(HEADER_READ_BYTES)
    const { bytesRead } = await handle.read(buffer, 0, HEADER_READ_BYTES, 0)
    const head = buffer.subarray(0, bytesRead)
    return hasNativeExecutableMagic(head) ? null : head.toString("utf8")
  } catch (error) {
    if (isNodeErrorWithCode(error) && error.code === "EISDIR") return null
    throw error
  } finally {
    await handle.close()
  }
}

// `~/.omo/install.json` `binPath` is written by the standalone omo installer (packages/get-worker/scripts/install.sh).
async function isNativeInstallTarget(path: string): Promise<boolean> {
  const binPath = await readNativeInstallBinPath()
  if (binPath === null) return false
  const [candidate, recorded] = await Promise.all([canonicalPath(path), canonicalPath(binPath)])
  return process.platform === "win32" ? candidate.toLowerCase() === recorded.toLowerCase() : candidate === recorded
}

async function readNativeInstallBinPath(): Promise<string | null> {
  let text: string
  try {
    text = await readFile(join(userHomeDir(), ".omo", "install.json"), "utf8")
  } catch (error) {
    if (isNodeErrorWithCode(error) && (error.code === "ENOENT" || error.code === "ENOTDIR")) return null
    throw error
  }
  try {
    const receipt: unknown = JSON.parse(text)
    const binPath = isPlainRecord(receipt) ? receipt["binPath"] : undefined
    return typeof binPath === "string" && binPath !== "" ? binPath : null
  } catch {
    return null
  }
}

async function canonicalPath(path: string): Promise<string> {
  try {
    return await realpath(path)
  } catch (error) {
    if (isNodeErrorWithCode(error) && error.code === "ENOENT") return resolve(path)
    throw error
  }
}
