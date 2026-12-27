// Default: isolated synthetic replay. From a full checkout on a disposable hosted runner:
//   bun hosted-macos-spaces.ts --live <output-directory>
// Offline: bun hosted-macos-spaces.ts --compare <committed.tsv> <measured.tsv>
import { readFileSync } from "node:fs"
import { formatRow, LEDGER_HEADER, parseLedger, IMAGES, unsupportedHostReason } from "./hosted-macos-live-ledger.ts"
import { SPACE_ROWS, gradeSpaces, type Observations, spaceRows } from "./hosted-macos-spaces-grade.ts"
import { compareLedgers } from "./hosted-macos-spaces-safe-ledger.ts"

const notRun = { kind: "error", note: "outside placement replay" } as const
const unknown = { targetOnScreen: null, active: null, target: null }
const absent = { result: notRun, around: { before: unknown, after: unknown } }

function snapshot(fullScreen: number): Observations {
  return {
    before: {
      spaces: { active: 1, target: [1], person: null, displayCurrent: [1], note: "desktop" },
      targetOnScreen: true,
      hw: notRun,
      sck: notRun,
      axWindows: notRun,
      axPress: notRun,
    },
    person: { started: true, fullScreenOutcome: "entered", note: "synthetic full-screen window" },
    after: {
      spaces: {
        active: fullScreen,
        target: [1],
        person: [fullScreen],
        displayCurrent: [fullScreen],
        note: "full screen",
      },
      targetOnScreen: false,
      personOnScreen: true,
      hw: absent,
      sck: absent,
      axWindows: absent,
      axPress: absent,
      visit: notRun,
      comeback: notRun,
    },
  }
}

const [mode, first, second, ...extra] = process.argv.slice(2)
const image = process.env.PROBE_IMAGE
const reason = unsupportedHostReason({
  platform: process.platform,
  githubActions: process.env.GITHUB_ACTIONS,
  runnerEnvironment: process.env.RUNNER_ENVIRONMENT,
  image,
})
if (mode === "--compare" && first && second && !extra.length) {
  const committed = readFileSync(first, "utf8")
  const measured = readFileSync(second, "utf8")
  const mismatches = compareLedgers(committed, measured)
  const rows = parseLedger(measured, SPACE_ROWS)
  if (!rows.length || rows.some((row) => !IMAGES.some((os) => os === row.image)))
    mismatches.push("missing or unsupported image")
  for (const image of new Set(rows.map((row) => row.image))) {
    if (rows.filter((row) => row.image === image).length !== SPACE_ROWS.length)
      mismatches.push(`incomplete rows for ${image}`)
  }
  for (const mismatch of mismatches) console.error(`MISMATCH ${mismatch}`)
  process.exitCode = mismatches.length ? 1 : 0
} else if (mode !== undefined && (mode !== "--live" || !first || second !== undefined)) {
  console.error("expected --live <dir> or --compare <committed.tsv> <measured.tsv>")
  process.exitCode = 2
} else if (reason !== null || (image !== "macos-15" && image !== "macos-26")) {
  console.error(`Spaces probe refused: ${reason}`)
  process.exitCode = 2
} else if (mode === "--live" && first) {
  const { probe } = await import("./hosted-macos-spaces-live.ts")
  await probe(image, first)
} else {
  const fixture = snapshot(image === "macos-15" ? 8 : 10)
  const rows = spaceRows(gradeSpaces(fixture), image)
  process.stdout.write(`### Synthetic placement replay (${image}). Live placement: UNMEASURED\n\n`)
  process.stdout.write(`\`\`\`tsv\n${[LEDGER_HEADER, ...rows.map(formatRow)].join("\n")}\n\`\`\`\n`)
  const placed = new Set(["second-space-fullscreen", "copy-spaces", "display-spaces"])
  if (
    rows.length !== SPACE_ROWS.length ||
    rows.some(({ question, verdict }) => verdict !== (placed.has(question) ? "CONFIRMS" : "UNMEASURED"))
  )
    throw new Error("unexpected synthetic placement verdicts")
}
