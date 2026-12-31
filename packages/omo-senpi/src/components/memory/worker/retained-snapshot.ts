import { createHash } from "node:crypto"
import { join } from "node:path"
import { lstat, readFile, readdir } from "@oh-my-opencode/memory-core/fs"

export function missing(error: unknown) {
  return error instanceof Error && "code" in error && error.code === "ENOENT"
}

// A sync may replace a note with the same bytes. Only the run directory's
// identity, the saved paths and their contents identify a version.
export async function retainedSnapshot(folder: string, repo: string) {
  const root = await lstat(folder, { bigint: true })
  if (!root.isDirectory()) throw new Error("Invalid saved folder")
  const hash = createHash("sha256").update(
    JSON.stringify([folder, String(root.dev), String(root.ino), String(root.birthtimeNs)]),
  )
  let changed = false
  async function visit(saved: string, current: string | undefined, run = false) {
    const entries = await readdir(saved, { withFileTypes: true })
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const entry of entries) {
      const copy = join(saved, entry.name)
      // Each attempt mirrors the repository. Receipt and old bookkeeping files live beside the attempts.
      if (run && entry.isFile() && !entry.name.endsWith(".md")) continue
      const path = run && entry.isDirectory() ? repo : current && join(current, entry.name)
      const existing = path
        ? await lstat(path).catch((error: unknown) => {
            if (!missing(error)) throw error
            return undefined
          })
        : undefined
      if (entry.isDirectory()) {
        await visit(copy, existing?.isDirectory() ? path : undefined)
      } else if (entry.isFile()) {
        const body = await readFile(copy)
        hash.update(JSON.stringify([copy, createHash("sha256").update(body).digest("hex")]))
        if (!path || !existing?.isFile() || !body.equals(await readFile(path))) changed = true
      } else throw new Error("Invalid saved note")
    }
  }
  await visit(folder, repo, true)
  return changed ? JSON.stringify({ folder, version: hash.digest("hex") }) : undefined
}
