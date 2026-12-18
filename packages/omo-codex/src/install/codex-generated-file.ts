import { open, readFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { omoHomeDir, userHomeDir } from "@oh-my-opencode/utils/home-directory"

// A generated wrapper or shim keeps its marker on the second line, so a bounded prefix is enough, and a
// ~260 MB native binary is never read into memory to decide that it is not ours (#10205).
const HEADER_BYTES = 4096

// ELF, Mach-O (32/64-bit, both byte orders, universal) and PE: compiled executables are never generated
// text wrappers, even when their bytes embed the marker string (the native omo binary bundles this module).
const EXECUTABLE_MAGIC: readonly (readonly number[])[] = [
  [0x7f, 0x45, 0x4c, 0x46],
  [0xfe, 0xed, 0xfa, 0xce],
  [0xfe, 0xed, 0xfa, 0xcf],
  [0xce, 0xfa, 0xed, 0xfe],
  [0xcf, 0xfa, 0xed, 0xfe],
  [0xca, 0xfe, 0xba, 0xbe],
  [0xbe, 0xba, 0xfe, 0xca],
  [0x4d, 0x5a],
]

function isExecutableImage(head: Uint8Array): boolean {
  return EXECUTABLE_MAGIC.some((magic) => magic.every((byte, index) => head[index] === byte))
}

/**
 * The text head of a file this installer may have generated, or undefined when it cannot be one:
 * a compiled executable, or the binary the OmO Native installer recorded as its own.
 */
export async function readGeneratedFileHead(
  path: string,
  homeDir: string = userHomeDir(),
): Promise<string | undefined> {
  if (await isNativeInstallTarget(path, homeDir)) return undefined
  const handle = await open(path, "r")
  try {
    const head = new Uint8Array(HEADER_BYTES)
    const { bytesRead } = await handle.read(head, 0, HEADER_BYTES, 0)
    const bytes = head.subarray(0, bytesRead)
    return isExecutableImage(bytes) ? undefined : Buffer.from(bytes).toString("utf8")
  } finally {
    await handle.close()
  }
}

async function isNativeInstallTarget(path: string, homeDir: string): Promise<boolean> {
  let record: unknown
  try {
    record = JSON.parse(await readFile(join(omoHomeDir(process.env, homeDir), "install.json"), "utf8"))
  } catch {
    return false
  }
  const binPath: unknown = typeof record === "object" && record !== null ? Reflect.get(record, "binPath") : undefined
  return typeof binPath === "string" && binPath !== "" && resolve(binPath) === resolve(path)
}
