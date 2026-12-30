import { randomUUID } from "node:crypto"
import { chmod, copyFile, constants, lstat, mkdir, readFile, realpath, rename, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, isAbsolute, join, relative, sep } from "node:path"
import { omoHomeDir, userHomeDir } from "@oh-my-opencode/utils/home-directory"
import type { SignatureChecker } from "./signature"

export type PinResult =
  | { readonly kind: "pinned"; readonly path: string }
  | { readonly kind: "invalid" }
  | { readonly kind: "unavailable"; readonly reason: string }

function outsideTemp(path: string, roots: readonly string[]): void {
  for (const root of roots) {
    const rel = relative(root, path)
    if (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`))
      throw new Error("The keychain helper cannot live in a temporary directory")
  }
}

async function privatePath(path: string, kind: "parent" | "directory" | "file"): Promise<void> {
  const entry = await lstat(path)
  const uid = process.getuid?.()
  const mode = entry.mode & 0o7777
  const safe = kind === "parent" ? !(mode & 0o022) : mode === (kind === "file" ? 0o500 : 0o700)
  if (!(kind === "file" ? entry.isFile() : entry.isDirectory()) || (uid !== undefined && (entry.uid !== uid || !safe)))
    throw new Error(`Unsafe keychain helper ${kind}: expected a private user-owned ${kind}, not a link`)
}

async function defaultPinDir(): Promise<string> {
  const custom = process.env.OMO_HOME?.trim()
  const root = custom ? omoHomeDir() : join(userHomeDir(), "Library", "Application Support", "omo")
  if (!isAbsolute(root)) throw new Error("The keychain helper needs an absolute home directory")
  // Check the nearest existing ancestor before mkdir: even a not-yet-created home can point through a symlink.
  const forbidden = ["/tmp", "/private/tmp", tmpdir()]
  outsideTemp(root, forbidden)
  let existing = root
  for (;;) {
    try {
      outsideTemp(await realpath(existing), forbidden)
      break
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
      existing = dirname(existing)
    }
  }
  await mkdir(root, { recursive: true, mode: 0o700 })
  await privatePath(root, "parent")
  const dir = join(root, "keychain-helper")
  await mkdir(dir, { recursive: true, mode: 0o700 })
  return dir
}

/** Re-check the destination after atomic replacement and immediately before spawning a cached helper. */
export async function checkPinnedPath(path: string): Promise<void> {
  await privatePath(dirname(dirname(path)), "parent")
  await privatePath(dirname(path), "directory")
  await privatePath(path, "file")
}

/** The ACL names one path across releases. Verify the private copy, never execute the installer-owned source. */
export async function pinVerifiedCopy(source: string, verify: SignatureChecker, dir?: string): Promise<PinResult> {
  try {
    dir ??= await defaultPinDir()
    await privatePath(dirname(dir), "parent")
    await privatePath(dir, "directory")
    const path = join(dir, "omo-keychain")
    const pinned = { kind: "pinned", path } as const
    // Reuse the installed copy across processes, but never follow a link or accept a different build by name.
    try {
      await privatePath(path, "file")
      if ((await readFile(source)).equals(await readFile(path))) {
        const verdict = await verify(path).catch(async (error: unknown) => {
          await rm(path, { force: true })
          throw error
        })
        if (verdict === "valid") return pinned
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
    }
    const partial = `${path}.${randomUUID()}`
    await copyFile(source, partial, constants.COPYFILE_EXCL)
    try {
      // Windows maps 0500 to READONLY, which blocks the next atomic rename over this file.
      // Set the mode on the private staging file only, never on the existing trusted path.
      await chmod(partial, process.platform === "win32" ? 0o700 : 0o500)
      if ((await verify(partial)) !== "valid") return { kind: "invalid" }
      await rename(partial, path)
      await checkPinnedPath(path)
      return pinned
    } finally {
      await rm(partial, { force: true })
    }
  } catch (error) {
    return { kind: "unavailable", reason: error instanceof Error ? error.message : String(error) }
  }
}
