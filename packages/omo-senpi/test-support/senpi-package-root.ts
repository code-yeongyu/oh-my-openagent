import { existsSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

/** The installed senpi package root, found by manifest name so it holds for a bundled entry and a linked checkout. */
export function senpiPackageRoot(): string {
  let dir = dirname(fileURLToPath(import.meta.resolve("@code-yeongyu/senpi")))
  for (;;) {
    const manifest = join(dir, "package.json")
    if (
      existsSync(manifest) &&
      (JSON.parse(readFileSync(manifest, "utf8")) as { name?: unknown }).name === "@code-yeongyu/senpi"
    )
      return dir
    const parent = dirname(dir)
    if (parent === dir) throw new Error("the installed @code-yeongyu/senpi package root was not found")
    dir = parent
  }
}
