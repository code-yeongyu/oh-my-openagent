import { fileIdentity, sameIdentity } from "../git/git-dir"
import { basename, dirname, join } from "node:path"
import { existsSync, lstat, readFile, stat, writeFile } from "../fs/resilient"
import {
  hashBytes,
  inspect,
  offer,
  type PreparedChange,
  type PublicationTarget,
  type Version,
} from "./worktree-publication-files"
import { checkout, union } from "./worktree-publication-prepare"
import { publicationMarker } from "./worktree-publication-index"

export type Kept = Map<string, string | undefined>

// A writer can create a file by appending between rename and link. The original
// must survive even after the writer stages the newly created file.
export async function rescue(
  tree: PublicationTarget,
  kept: string,
  entry: PreparedChange,
  input: Version,
  expected: Version,
  patch: Kept,
) {
  const { path, oldMode } = entry
  const dir = tree.parent.dir
  if (!input.oid || !(await inspect(dir, path))) return
  const actual = await readFile(join(dir, path))
  if (expected.oid && union(await checkout(tree, path, expected.oid), actual) === actual) return
  if (union(await checkout(tree, path, input.oid), actual) === actual) {
    patch.set(path, oldMode + " " + input.oid)
    return
  }
  const tag = hashBytes(Buffer.from(kept + path)).slice(0, 12)
  const date = (await stat(publicationMarker(tree))).mtime.toISOString().slice(0, 10)
  const name = basename(path).slice(-70)
  for (let i = 0; ; i++) {
    const copy = "reference/kept/" + date + "-" + tag + (i ? "-" + i : "") + "-" + name
    const source = kept + ".rescue-" + tag + "-" + i
    const identity = source + ".identity"
    const placed = await inspect(dir, copy)
    if (placed) {
      if (!existsSync(source)) continue
      const ours = await stat(source, { bigint: true })
      if (placed.dev !== ours.dev || placed.ino !== ours.ino) {
        if (!existsSync(identity)) continue
        const saved = JSON.parse(await readFile(identity, "utf8"))
        const actual = await lstat(join(dir, copy), { bigint: true })
        if (
          !actual.isFile() ||
          !sameIdentity(fileIdentity(actual), saved) ||
          !(await readFile(source)).equals(await readFile(join(dir, copy)))
        )
          continue
      }
    } else {
      const content = await checkout(tree, copy, input.oid)
      if (!existsSync(source)) {
        await writeFile(source, content, { flag: "wx", mode: 0o600 })
        tree.afterPublicationWrite?.()
      } else if (!content.equals(await readFile(source))) continue
      if (existsSync(identity)) continue
      if (
        !(await offer(tree, copy, source, (info) =>
          writeFile(identity, JSON.stringify(fileIdentity(info)), { flag: "wx", flush: true }),
        ))
      )
        continue
    }
    const empty = await tree.exec.run(["hash-object", "-w", "--stdin"], { cwd: dir, stdin: "", timeoutMs: 30000 })
    if (empty.code !== 0) throw new Error(empty.stderr)
    tree.afterPublicationWrite?.()
    patch.set(path, oldMode + " " + empty.stdout.trim())
    patch.set(copy, "100644 " + input.oid)
    await writeFile(
      join(dirname(tree.commonConfigPath), "omo-kept-notice"),
      "An earlier version of " + path + " is in " + copy + ". Compare both before replacing either.\n",
      { flag: "a" },
    )
    tree.afterPublicationWrite?.()
    return
  }
}
