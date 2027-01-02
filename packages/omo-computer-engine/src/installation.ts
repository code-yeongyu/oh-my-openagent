import { accessSync, closeSync, constants, openSync, readSync, statSync } from "node:fs"
import { join } from "node:path"

import { type ComputerEngineFile, type ComputerEngineHost, computerEngineFiles } from "./layout.ts"

type FileRefusal = {
  readonly file: ComputerEngineFile
  readonly dir: string
  readonly message: string
}

export type InstallationRefusal =
  | (FileRefusal & { readonly code: "missing" | "not-executable" })
  /** `builtFor` is undefined for a file that is no executable of a known system. */
  | (FileRefusal & { readonly code: "wrong-architecture"; readonly builtFor: ComputerEngineHost | undefined })

const HEADER_BYTES = 20

/** The system a thin 64-bit Mach-O or ELF file was built for. */
function builtFor(path: string): ComputerEngineHost | undefined {
  const header = Buffer.alloc(HEADER_BYTES)
  const file = openSync(path, "r")
  try {
    readSync(file, header, 0, HEADER_BYTES, 0)
  } finally {
    closeSync(file)
  }
  if (header.readUInt32LE(0) === 0xfeedfacf) {
    const cpuType = header.readUInt32LE(4)
    if (cpuType === 0x0100000c) return "darwin-arm64"
    return cpuType === 0x01000007 ? "darwin-x64" : undefined
  }
  if (header.toString("latin1", 0, 6) === "\x7fELF\x02\x01") {
    const machine = header.readUInt16LE(18)
    if (machine === 183) return "linux-arm64"
    return machine === 62 ? "linux-x64" : undefined
  }
  return undefined
}

function mayExecute(path: string): boolean {
  try {
    accessSync(path, constants.X_OK)
    return true
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "EACCES") return false
    throw error
  }
}

/** The first file in `dir` that keeps the engine of `host` from working there, or undefined for a complete one. */
export function refuseInstallation(dir: string, host: ComputerEngineHost): InstallationRefusal | undefined {
  for (const file of computerEngineFiles(host)) {
    const path = join(dir, file)
    if (!statSync(path, { throwIfNoEntry: false })?.isFile()) {
      return { code: "missing", file, dir, message: `${file} is missing from ${dir}.` }
    }
    if (!mayExecute(path)) {
      return { code: "not-executable", file, dir, message: `${file} in ${dir} is not executable.` }
    }
    const actual = builtFor(path)
    if (actual !== host) {
      const what = actual === undefined ? "is no executable of a known system" : `is built for ${actual}`
      const message = `${file} in ${dir} ${what}, and this package needs ${host}.`
      return { code: "wrong-architecture", file, dir, builtFor: actual, message }
    }
  }
  return undefined
}
