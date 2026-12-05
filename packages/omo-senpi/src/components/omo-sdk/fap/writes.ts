import { readdir, realpath, stat } from "node:fs/promises"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"

// On a case-insensitive volume realpath may retain the requested case. Use the directory entry's actual spelling,
// not an unconditional lowercase (which merges distinct files on a case-sensitive volume).
async function spelling(path: string): Promise<string> {
  const parent = dirname(path)
  if (parent === path) return path
  const actualParent = await spelling(parent)
  const name = basename(path)
  const names = await readdir(actualParent)
  if (names.includes(name)) return join(actualParent, name)
  const candidates = names.filter((n) => n.normalize("NFC").toLowerCase() === name.normalize("NFC").toLowerCase())
  if (candidates.length === 1) {
    const candidate = join(actualParent, candidates[0])
    const [a, b] = await Promise.all([stat(path, { bigint: true }), stat(candidate, { bigint: true })])
    if (a.dev === b.dev && a.ino === b.ino) return candidate
  }
  throw new Error("ambiguous path spelling")
}

export async function writeClaims(workspace: string, values: unknown) {
  if (!Array.isArray(values) || values.length > 64) throw new Error("invalid writes")
  const root = await spelling(await realpath(workspace))
  const claims = new Set<string>()
  for (const value of values) {
    if (
      typeof value !== "string" ||
      !value ||
      value !== value.trim() ||
      value.length > 4096 ||
      /[\x00-\x1f\\]/.test(value) ||
      value.split("/").includes("..")
    )
      throw new Error("invalid resource")
    if (value.startsWith("ref:")) {
      if (!/^ref:[A-Za-z0-9][A-Za-z0-9._/#:@-]{0,254}$/.test(value)) throw new Error("invalid ref")
      claims.add(value)
      continue
    }
    const file = await spelling(await realpath(resolve(root, value)))
    const inside = relative(root, file)
    if (!inside || inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside))
      throw new Error("outside workspace")
    const info = await stat(file)
    if (!info.isFile() || info.nlink !== 1) throw new Error("not a unique file")
    claims.add(file)
  }
  return [...claims].sort()
}
