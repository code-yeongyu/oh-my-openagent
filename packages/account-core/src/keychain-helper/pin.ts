import { createHash } from "node:crypto"
import { chmod, copyFile, constants, mkdir, readFile, rename, rm, stat } from "node:fs/promises"
import { homedir } from "node:os"
import { basename, join } from "node:path"
import { omoHomeDir } from "@oh-my-opencode/utils/home-directory"
import type { SignatureVerdict } from "./signature"

const FIXED_DIR = "keychain-helper"
const FIXED_FILE = "omo-keychain"
const DIGEST_CHARS = 32

async function sourceDigest(source: string): Promise<string> {
  return createHash("sha256").update(await readFile(source)).digest("hex").slice(0, DIGEST_CHARS)
}


async function defaultPinDir(): Promise<string> {
  // Keychain ACLs bind to the helper path. Keep it user-owned and version-independent, never in TMPDIR.
  const configured = process.env.OMO_HOME?.trim()
  const userHome = process.env.HOME?.trim() || homedir()
  const root = configured
    ? omoHomeDir(process.env, userHome)
    : process.platform === "darwin"
      ? join(userHome, "Library", "Application Support", "omo")
      : omoHomeDir(process.env, userHome)
  const dir = join(root, FIXED_DIR)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  await chmod(dir, 0o700)
  return dir
}

async function fileVerdict(
  path: string,
  verify: (path: string) => Promise<SignatureVerdict>,
): Promise<SignatureVerdict | "absent"> {
  try {
    if (!(await stat(path)).isFile()) return "absent"
  } catch {
    return "absent"
  }
  return verify(path)
}

export type PinResult =
  | { readonly kind: "pinned"; readonly path: string }
  | { readonly kind: "invalid" }
  | { readonly kind: "unavailable"; readonly reason: string }

const pinned = new Map<string, Promise<PinResult>>()

async function sourceIdentity(source: string): Promise<string> {
  const info = await stat(source)
  return `${source}\0${info.dev}\0${info.ino}\0${info.size}\0${info.mtimeMs}\0${info.ctimeMs}`
}

async function copyAndVerify(
  source: string,
  verify: (path: string) => Promise<SignatureVerdict>,
  dir: string,
  stable: boolean,
): Promise<PinResult> {
  let target: string
  try {
    target = stable ? join(dir, FIXED_FILE) : join(dir, `${await sourceDigest(source)}-${basename(source)}`)
  } catch (error) {
    return { kind: "unavailable", reason: error instanceof Error ? error.message : String(error) }
  }
  try {
    if (!stable && (await fileVerdict(target, verify)) === "valid") return { kind: "pinned", path: target }
  } catch (error) {
    return { kind: "unavailable", reason: error instanceof Error ? error.message : String(error) }
  }
  const temporary = `${target}.${process.pid}.partial`
  const unavailable = (error: unknown): PinResult => ({
    kind: "unavailable",
    reason: error instanceof Error ? error.message : String(error),
  })
  try {
    await copyFile(source, temporary, constants.COPYFILE_EXCL)
    await chmod(temporary, 0o500)
  } catch (error) {
    await rm(temporary, { force: true })
    if ((await fileVerdict(target, verify).catch(() => "absent" as const)) === "valid")
      return { kind: "pinned", path: target }
    return unavailable(error)
  }
  let verdict: SignatureVerdict
  try {
    verdict = await verify(temporary)
  } catch (error) {
    await rm(temporary, { force: true })
    return unavailable(error)
  }
  if (verdict !== "valid") {
    await rm(temporary, { force: true })
    return { kind: "invalid" }
  }
  try {
    await rename(temporary, target)
  } catch (error) {
    await rm(temporary, { force: true })
    if ((await fileVerdict(target, verify).catch(() => "absent" as const)) === "valid")
      return { kind: "pinned", path: target }
    return unavailable(error)
  }
  return { kind: "pinned", path: target }
}

/**
 * Copies a located helper to a path determined by its bytes, makes the copy read-only, and verifies the COPY.
 * The process then spawns only that copy, so a file written to the original path later (a dev build, a broken
 * install) is never executed. The same bytes keep the same path, including across processes, because a macOS
 * trusted-application entry can name that path: a fresh random name on every launch never matches it.
 * One copy is kept per source file identity; a source that changes gets a fresh copy.
 */
export async function pinVerifiedCopy(
  source: string,
  verify: (path: string) => Promise<SignatureVerdict>,
  dir?: string,
): Promise<PinResult> {
  let identity: string
  let resolved: string
  const stable = dir === undefined
  try {
    resolved = dir ?? (await defaultPinDir())
    identity = `${resolved}\0${await sourceIdentity(source)}`
  } catch (error) {
    return { kind: "unavailable", reason: error instanceof Error ? error.message : String(error) }
  }
  const known = pinned.get(identity)
  if (known !== undefined) {
    const result = await known
    if (result.kind !== "pinned") return result
    let verdict: SignatureVerdict
    try {
      verdict = await verify(result.path)
    } catch (error) {
      pinned.delete(identity)
      await rm(result.path, { force: true })
      return { kind: "unavailable", reason: error instanceof Error ? error.message : String(error) }
    }
    if (verdict === "valid") return result
  }
  const created = Promise.resolve(resolved).then(
    (target) => copyAndVerify(source, verify, target, stable),
    (error: unknown): PinResult => ({
      kind: "unavailable",
      reason: error instanceof Error ? error.message : String(error),
    }),
  )
  pinned.set(identity, created)
  const result = await created
  if (result.kind !== "pinned") pinned.delete(identity)
  return result
}
