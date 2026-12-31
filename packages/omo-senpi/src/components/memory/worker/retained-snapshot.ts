import { createHash } from "node:crypto"
import { join } from "node:path"

import { lstat, readFile, readdir } from "@oh-my-opencode/memory-core/fs"

export function noticeError(path: string, error: unknown) {
  const source = error instanceof Error && "path" in error && typeof error.path === "string" ? error.path : path
  const reason =
    error instanceof SyntaxError
      ? "invalid JSON"
      : error instanceof Error && "code" in error
        ? String(error.code)
        : String(error)
  // Atomic writes and lock attempts use a fresh name each time. Report the stable destination.
  return source.replace(/\.(?:tmp|candidate)-\d+-[a-f0-9-]+$/u, "") + " (" + reason + ")"
}

// Receipt and lock writes change directory timestamps. Identify the directory
// itself by its creation and file ids, then hash only the saved note tree.
export async function retainedSnapshot(folder: string, repo: string, problem?: string) {
  const hash = createHash("sha256")
  const errors: string[] = problem ? [problem] : []
  let changed = false
  let files = 0
  function include(...parts: string[]) {
    hash.update(JSON.stringify(parts))
  }
  async function visit(saved: string, current: string | undefined, root = false) {
    const entries = await readdir(saved, { withFileTypes: true })
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const entry of entries) {
      if (root && !entry.isDirectory()) continue
      const copy = join(saved, entry.name)
      const path = root ? repo : current && join(current, entry.name)
      try {
        const info = await lstat(copy, { bigint: true })
        include(copy, String(info.dev), String(info.ino), String(info.birthtimeNs))
        const existing =
          path && !root
            ? await lstat(path).catch((error: NodeJS.ErrnoException) => {
                if (error.code !== "ENOENT") errors.push(noticeError(path, error))
                return undefined
              })
            : undefined
        if (info.isDirectory()) {
          await visit(copy, root || existing?.isDirectory() ? path : undefined)
        } else if (info.isFile()) {
          files++
          const body = await readFile(copy)
          include(createHash("sha256").update(body).digest("hex"))
          if (!path || !existing?.isFile() || !body.equals(await readFile(path))) changed = true
        } else errors.push(copy + " (not a regular note)")
      } catch (error) {
        errors.push(noticeError(copy, error))
      }
    }
  }
  include(folder)
  try {
    const info = await lstat(folder, { bigint: true })
    include(String(info.dev), String(info.ino), String(info.birthtimeNs))
    if (info.isDirectory()) await visit(folder, repo, true)
    else errors.push(folder + " (not a directory)")
  } catch (error) {
    errors.push(noticeError(folder, error))
  }
  include(...errors)
  return { version: hash.digest("hex"), errors, changed, files }
}
