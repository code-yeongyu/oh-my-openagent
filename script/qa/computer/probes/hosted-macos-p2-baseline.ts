import { readFileSync } from "node:fs"
const rows = ["post-to-pid-echo", "post-to-pid-off-space"] as const
const images = ["macos-15", "macos-26"] as const
const verdicts = ["CONFIRMS", "CONTRADICTS", "UNMEASURED"] as const
function parse(text: string): Map<string, string> {
  const lines = text.trim().split("\n")
  if (lines.shift() !== "row\timage\tverdict") throw new Error("invalid baseline header")
  const result = new Map<string, string>()
  for (const line of lines) {
    const [row = "", image = "", verdict = "", ...extra] = line.split("\t")
    if (
      extra.length ||
      !rows.includes(row as (typeof rows)[number]) ||
      !images.includes(image as (typeof images)[number]) ||
      !verdicts.includes(verdict as (typeof verdicts)[number])
    )
      throw new Error(`invalid row: ${line}`)
    const key = `${row}@${image}`
    if (result.has(key)) throw new Error(`duplicate row: ${key}`)
    result.set(key, verdict)
  }
  if (result.size !== rows.length * images.length) throw new Error("incomplete row set")
  return result
}
const [baseline, fresh] = process.argv.slice(2)
if (!baseline || !fresh) throw new Error("usage: bun hosted-macos-p2-baseline.ts baseline.tsv fresh.tsv")
const before = parse(readFileSync(baseline, "utf8"))
const after = parse(readFileSync(fresh, "utf8"))
const drift = [...before].filter(([key, value]) => after.get(key) !== value)
if (drift.length) {
  console.error(`baseline drift: ${drift.map(([key, value]) => `${key} ${value}->${after.get(key)}`).join(", ")}`)
  process.exit(1)
}
console.log("baseline match: versioned UNMEASURED P2 baseline")
