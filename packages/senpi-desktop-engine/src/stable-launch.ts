import { createHash, randomUUID } from "node:crypto"
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { DESKTOP_ENGINE_BINARY, isExecutable } from "./locator"

interface StableFile {
  readonly path: string
  readonly sha256: string
  /** What it is called in the stable directory. */
  readonly name: string
}

export interface StableEngineSource {
  readonly path: string
  readonly sha256: string
  readonly version: string
  readonly directory: string
  readonly name?: string
  /** Files the engine needs in its directory. They are in place before the engine is. */
  readonly beside?: readonly StableFile[]
}

export function engineSha256(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex")
}

/** Replaces what is missing, changed or not executable, in one step that leaves a running image alone. */
function place(file: StableFile, directory: string, verifySignature: (path: string) => boolean): string {
  const path = join(directory, file.name)
  if (!existsSync(path) || engineSha256(path) !== file.sha256 || !isExecutable(path)) {
    const staging = join(directory, `.engine-${randomUUID()}`)
    try {
      writeFileSync(staging, readFileSync(file.path), { flag: "wx", mode: 0o755 })
      chmodSync(staging, 0o755)
      if (engineSha256(staging) !== file.sha256) throw new Error(`${file.path}: SHA-256 changed`)
      if (!verifySignature(staging)) throw new Error(`${file.path}: release signature verification failed`)
      renameSync(staging, path)
    } finally {
      rmSync(staging, { force: true })
    }
  }
  if (engineSha256(path) !== file.sha256) throw new Error(`${path}: SHA-256 mismatch`)
  return path
}

/**
 * The callback must spawn synchronously: macOS posix_spawn has committed the image before
 * returning. SQLite's exclusive file lock also works across processes and dies with its owner.
 */
export function launchStableEngine<T>(
  source: StableEngineSource,
  spawn: (path: string) => T,
  verifySignature: (path: string) => boolean,
): { readonly path: string; readonly value: T } {
  mkdirSync(source.directory, { recursive: true })
  const lock = new DatabaseSync(join(source.directory, "launch.lock"))
  try {
    lock.exec("PRAGMA busy_timeout = 30000")
    lock.exec("BEGIN EXCLUSIVE")
    for (const file of source.beside ?? []) place(file, source.directory, verifySignature)
    const { path: from, sha256, name = DESKTOP_ENGINE_BINARY } = source
    const path = place({ path: from, sha256, name }, source.directory, verifySignature)
    writeFileSync(
      join(source.directory, "release.json"),
      JSON.stringify({
        version: source.version,
        sha256: source.sha256,
      }),
    )
    const value = spawn(path)
    return { path, value }
  } finally {
    lock.close()
  }
}
