import { readFileSync } from "node:fs"

type Image = "macos-15" | "macos-26"
type RowId = "post-to-pid-echo" | "post-to-pid-off-space"
type Verdict = "CONFIRMS" | "CONTRADICTS" | "UNMEASURED"
type Record = { cell: string; image: Image; verdict: Verdict; line: string }

const rows = ["post-to-pid-echo", "post-to-pid-off-space"] as const
const images = ["macos-15", "macos-26"] as const
const verdicts = ["CONFIRMS", "CONTRADICTS", "UNMEASURED"] as const
const header = "row\timage\tverdict\tevidence\trun\tprobe\timage_major"
const cellKey = (row: RowId, image: Image) => `${row}@${image}`

function fail(message: string): never {
  throw new Error(message)
}

function parseBaseline(text: string): Map<string, Verdict> {
  const lines = text.trimEnd().split("\n")
  if (lines.shift() !== "row\timage\tverdict") fail("invalid baseline header")
  const result = new Map<string, Verdict>()
  for (const line of lines) {
    const fields = line.split("\t")
    if (fields.length !== 3) fail("invalid baseline row shape")
    const [row, image, verdict] = fields
    if (!rows.includes(row as RowId) || !images.includes(image as Image) || !verdicts.includes(verdict as Verdict))
      fail("invalid baseline row value")
    const cell = cellKey(row as RowId, image as Image)
    if (result.has(cell)) fail("duplicate baseline cell")
    result.set(cell, verdict as Verdict)
  }
  if (result.size !== rows.length * images.length) fail("incomplete baseline row set")
  return result
}

function parseLedger(text: string, requireSingleImage: boolean): Record[] {
  const lines = text.trimEnd().split("\n")
  if (lines.shift() !== header) fail("invalid fragment header")
  if (lines.some((line) => line === header || line === "row\timage\tverdict")) fail("duplicate fragment header")
  const result: Record[] = []
  let fragmentImage: Image | undefined
  for (const line of lines) {
    const fields = line.split("\t")
    if (fields.length !== 7) fail("invalid fragment row shape")
    const [row, image, verdict, evidence, run, probe, imageMajor] = fields
    if (!rows.includes(row as RowId) || !images.includes(image as Image) || !verdicts.includes(verdict as Verdict))
      fail("invalid fragment row value")
    if (requireSingleImage && fragmentImage !== undefined && fragmentImage !== image) fail("fragment mixes images")
    fragmentImage = image as Image
    if (!evidence || !/^run https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/actions\/runs\/[0-9]+\/attempts\/[0-9]+$/.test(run))
      fail("missing or invalid provenance")
    const expectedProbe = `bun script/qa/computer/probes/hosted-macos-p2-pid-route.ts (${image})`
    if (probe !== expectedProbe || imageMajor !== image.slice("macos-".length)) fail("invalid fragment provenance")
    result.push({ cell: cellKey(row as RowId, image as Image), image: image as Image, verdict: verdict as Verdict, line })
  }
  if (fragmentImage === undefined || (requireSingleImage && result.length !== rows.length)) fail("incomplete fragment")
  return result
}

export function assembleFragments(fragments: readonly string[]): string {
  if (fragments.length !== images.length) fail("expected one fragment per image")
  const merged = new Map<string, Record>()
  const seenImages = new Set<Image>()
  for (const fragment of fragments) {
    const records = parseLedger(fragment, true)
    const image = records[0].image
    if (seenImages.has(image)) fail("duplicate image fragment")
    seenImages.add(image)
    for (const record of records) {
      if (merged.has(record.cell)) fail("duplicate fragment cell")
      merged.set(record.cell, record)
    }
  }
  if (merged.size !== rows.length * images.length) fail("incomplete fragment set")
  return [header, ...[...merged.values()].map((record) => record.line)].join("\n") + "\n"
}

function compare(baselineText: string, freshText: string): void {
  const before = parseBaseline(baselineText)
  const after = parseLedger(freshText, false)
  if (after.length !== rows.length * images.length) fail("incomplete fresh row set")
  for (const record of after) {
    if (record.verdict === "UNMEASURED") fail("native result is unmeasured")
    if (before.get(record.cell) !== "UNMEASURED") fail("baseline is not unmeasured")
  }
}

if (import.meta.main) {
  const [baseline, ...inputs] = process.argv.slice(2)
  if (!baseline || inputs.length === 0) fail("usage: bun hosted-macos-p2-baseline.ts baseline.tsv fragment.tsv ...")
  const baselineText = readFileSync(baseline, "utf8")
  const fresh = inputs.length === 1 ? readFileSync(inputs[0], "utf8") : assembleFragments(inputs.map((path) => readFileSync(path, "utf8")))
  compare(baselineText, fresh)
  console.log("validated P2 PID-route fragments; native verdicts are measured")
}
