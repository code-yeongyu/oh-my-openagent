import { AGREEMENTS_LOG_PATH } from "../agreements/types"
import type { TreeGit } from "../git/private-index"

const MIN_LENGTH = 20

// Only try lengths seen with this prefix. A quote can start anywhere in a
// note, and a large log may contain thousands of rows with the same prefix.
export class LogMaterial {
  private readonly rows = new Set<string>()
  private readonly lengths = new Map<string, Set<number>>()
  private readonly starts = new Set<number>()

  get empty() {
    return !this.rows.size
  }

  add(log: string) {
    for (const raw of log.split("\n")) {
      const row = raw.trim()
      if (row.length < MIN_LENGTH || (row.length < 2 * MIN_LENGTH && Array.from(row).length < MIN_LENGTH)) continue
      const prefix = row.slice(0, MIN_LENGTH)
      let lengths = this.lengths.get(prefix)
      if (!lengths) {
        this.starts.add(row.charCodeAt(0))
        lengths = new Set()
        this.lengths.set(prefix, lengths)
      }
      lengths.add(row.length)
      this.rows.add(row)
    }
  }

  // Match literal text. Rewritten JSON with different spacing or punctuation is the child's own text.
  exclude(text: string) {
    this.match(text, true)
  }

  contains(text: string) {
    return this.match(text, false)
  }

  private match(text: string, exclude: boolean) {
    for (let i = 0; i <= text.length - MIN_LENGTH; i++) {
      if (!this.starts.has(text.charCodeAt(i))) continue
      const lengths = this.lengths.get(text.slice(i, i + MIN_LENGTH))
      if (!lengths) continue
      for (const length of lengths) {
        if (i + length > text.length) continue
        const row = text.slice(i, i + length)
        if (exclude) this.rows.delete(row)
        else if (this.rows.has(row)) return true
      }
    }
    return false
  }
}

export async function logMaterial(run: TreeGit, ...trees: ReadonlyMap<string, string>[]) {
  const material = new LogMaterial()
  let previous = ""
  const logs = new Set<string>()
  for (const tree of trees) {
    const entry = tree.get(AGREEMENTS_LOG_PATH)
    if (entry?.startsWith("100")) logs.add(entry.slice(7))
  }
  for (const text of await Promise.all([...logs].map((oid) => run(["cat-file", "blob", oid])))) {
    // A normal append repeats all the complete rows of the launch log.
    const complete = previous.slice(0, previous.lastIndexOf("\n") + 1)
    material.add(text.startsWith(complete) ? text.slice(complete.length) : text)
    previous = text
  }
  return material
}
