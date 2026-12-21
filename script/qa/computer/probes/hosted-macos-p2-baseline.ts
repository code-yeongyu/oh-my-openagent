import { readFileSync } from "node:fs"

type Image = "macos-15" | "macos-26"
type RowId = "post-to-pid-echo" | "post-to-pid-off-space"
type Verdict = "CONFIRMS" | "CONTRADICTS" | "UNMEASURED"
type Record = { cell: string; image: Image; verdict: Verdict; line: string; run: string }

const rows = ["post-to-pid-echo", "post-to-pid-off-space"] as const
const images = ["macos-15", "macos-26"] as const
const verdicts = ["CONFIRMS", "CONTRADICTS", "UNMEASURED"] as const
const header = "row\timage\tverdict\tevidence\trun\tprobe\timage_major"
const cellKey = (row: RowId, image: Image) => `${row}@${image}`
const fail = (message: string): never => {
  throw new Error(message)
}

function linesOf(text: string): string[] {
  if (text.includes("\r") && !text.includes("\r\n")) fail("invalid carriage return")
  return text.replaceAll("\r\n", "\n").trimEnd().split("\n")
}

function parseBaseline(text: string): Map<string, Verdict> {
  const lines = linesOf(text)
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

function parseLedger(text: string, expectedRun: string | undefined, singleImage: boolean): Record[] {
  const lines = linesOf(text)
  if (lines.shift() !== header || lines.some((line) => line === header || line === "row\timage\tverdict"))
    fail("invalid or duplicate fragment header")
  const result: Record[] = []
  let fragmentImage: Image | undefined
  for (const line of lines) {
    const fields = line.split("\t")
    if (fields.length !== 7) fail("invalid fragment row shape")
    const [row, image, verdict, evidence, run, probe, imageMajor] = fields
    if (!rows.includes(row as RowId) || !images.includes(image as Image) || !verdicts.includes(verdict as Verdict))
      fail("invalid fragment row value")
    if (singleImage && fragmentImage !== undefined && fragmentImage !== image) fail("fragment mixes images")
    fragmentImage = image as Image
    if (
      !evidence ||
      !/^run https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/actions\/runs\/[0-9]+\/attempts\/[0-9]+$/.test(
        run,
      )
    )
      fail("missing or invalid provenance")
    if (expectedRun !== undefined && run !== `run ${expectedRun}`) fail("fragment run mismatch")
    if (
      probe !== `bun script/qa/computer/probes/hosted-macos-p2-pid-route.ts (${image})` ||
      imageMajor !== image.slice(6)
    )
      fail("invalid fragment provenance")
    result.push({
      cell: cellKey(row as RowId, image as Image),
      image: image as Image,
      verdict: verdict as Verdict,
      line,
      run,
    })
  }
  if (fragmentImage === undefined || (singleImage && result.length !== rows.length)) fail("incomplete fragment")
  return result
}

export function assembleFragments(fragments: readonly string[], expectedRun?: string): string {
  if (fragments.length !== images.length) fail("expected exactly two fragments")
  const merged = new Map<string, Record>()
  const seenImages = new Set<Image>()
  for (const fragment of fragments) {
    const records = parseLedger(fragment, expectedRun, true)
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

function compare(baselineText: string, freshText: string, expectedRun?: string): void {
  const before = parseBaseline(baselineText)
  const after = parseLedger(freshText, expectedRun, false)
  if (after.length !== rows.length * images.length) fail("incomplete fresh row set")
  const seen = new Set<string>()
  for (const record of after) {
    if (seen.has(record.cell)) fail("duplicate fresh cell")
    seen.add(record.cell)
    const expected = before.get(record.cell)
    if (expected === undefined || record.verdict !== expected || record.verdict === "UNMEASURED") fail("baseline drift")
  }
}

function expectedRunFromEnv(): string | undefined {
  const server = process.env.GITHUB_SERVER_URL
  const repo = process.env.GITHUB_REPOSITORY
  const run = process.env.GITHUB_RUN_ID
  const attempt = process.env.GITHUB_RUN_ATTEMPT
  if ([server, repo, run, attempt].every(Boolean)) return `${server}/${repo}/actions/runs/${run}/attempts/${attempt}`
  return undefined
}

if (import.meta.main) {
  try {
    const [baseline, first, second, extra] = process.argv.slice(2)
    if (!baseline || !first || !second || extra)
      fail("usage: bun hosted-macos-p2-baseline.ts baseline.tsv fragment15.tsv fragment26.tsv")
    const run = expectedRunFromEnv()
    const fresh = assembleFragments([readFileSync(first, "utf8"), readFileSync(second, "utf8")], run)
    compare(readFileSync(baseline, "utf8"), fresh, run)
    process.stdout.write(fresh)
  } catch (error) {
    console.error(error instanceof Error ? error.message : "ledger validation failed")
    process.exitCode = 1
  }
}
