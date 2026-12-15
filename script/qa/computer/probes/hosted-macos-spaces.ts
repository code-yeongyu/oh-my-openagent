// P1 placement fixtures. Only the Space IDs and visibility transitions from the synthetic
// windows in d5c27c8477 are replayed. This process never opens a window or invokes a helper.
import { formatRow, LEDGER_HEADER, unsupportedHostReason } from "./hosted-macos-live-ledger.ts"
import { gradeSpaces, type Observations, spaceRows } from "./hosted-macos-spaces-grade.ts"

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
    person: { started: true, enteredFullScreen: true, note: "synthetic full-screen window" },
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
      axWindows: notRun,
      axPress: absent,
      visit: notRun,
    },
  }
}

const image = process.env.PROBE_IMAGE
const reason = unsupportedHostReason({
  platform: process.platform,
  githubActions: process.env.GITHUB_ACTIONS,
  runnerEnvironment: process.env.RUNNER_ENVIRONMENT,
  image,
})
if (reason !== null || (image !== "macos-15" && image !== "macos-26")) {
  console.error(`placement replay refused: ${reason}`)
  process.exitCode = 2
} else {
  const fixture = snapshot(image === "macos-15" ? 8 : 10)
  const rows = spaceRows(gradeSpaces(fixture), image)
  process.stdout.write(`### Synthetic placement replay (${image}). Live placement: UNMEASURED\n\n`)
  process.stdout.write(`\`\`\`tsv\n${[LEDGER_HEADER, ...rows.map(formatRow)].join("\n")}\n\`\`\`\n`)
  const placed = new Set(["second-space-fullscreen", "copy-spaces", "display-spaces"])
  if (
    rows.length !== 9 ||
    rows.some(({ question, verdict }) => verdict !== (placed.has(question) ? "CONFIRMS" : "UNMEASURED"))
  )
    throw new Error("unexpected synthetic placement verdicts")
}
