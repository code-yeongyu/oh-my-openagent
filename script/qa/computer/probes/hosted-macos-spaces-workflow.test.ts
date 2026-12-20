import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"

const workflow = readFileSync(
  join(import.meta.dir, "../../../../.github/workflows/computer-live-macos-probe.yml"),
  "utf8",
)

function spacesLiveStep(): string {
  const start = workflow.indexOf("- name: Probe live Spaces placement")
  const end = workflow.indexOf("- name: Probe live accessibility, input and capture", start)
  expect(start).toBeGreaterThanOrEqual(0)
  expect(end).toBeGreaterThan(start)
  return workflow.slice(start, end)
}

test("Spaces live probe is a manual-only macOS 15/26 opt-in with sanitized runner output", () => {
  expect(workflow).toContain("options: [live, spaces, spaces-live]")
  expect(workflow).toContain("os: [macos-15, macos-26]")
  const step = spacesLiveStep()
  expect(step).toContain("github.event_name == 'workflow_dispatch' && inputs.probe == 'spaces-live'")
  expect(step).toContain("hosted-macos-spaces.ts --live")
  expect(step).toContain("Upload sanitized Spaces ledger")
  expect(step).not.toContain("observations.${{")
  expect(step).not.toMatch(/\b(?:sudo|tccutil|sqlite3|insertProbeRows|deleteProbeRows)\b/)
})

test("the existing generic live route remains separate", () => {
  expect(workflow).toContain("if: inputs.probe == 'live'")
  expect(workflow).toContain("hosted-macos-live.ts --out")
  expect(spacesLiveStep()).not.toContain("hosted-macos-live.ts")
})

import { sanitizeSpaceLedger, unmeasuredBaseline } from "./hosted-macos-spaces-safe-ledger.ts"
import { LEDGER_HEADER } from "./hosted-macos-live-ledger.ts"

const run = "https://github.com/code-yeongyu/oh-my-openagent/actions/runs/123/attempts/1"
const ids = [
  "second-space-fullscreen",
  "copy-spaces",
  "display-spaces",
  "hwcapture",
  "hwcapture-off-space",
  "sck-off-space",
  "ax-windows-off-space",
  "ax-press-off-space",
  "space-visit-activate",
]
const raw = `${[LEDGER_HEADER, ...ids.map((id) => `${id}\tmacos-15\tCONFIRMS\tuntrusted detail\tignored`)].join("\n")}\n`

test("safe Spaces ledger retains exactly nine rows with fixed reason codes and public run link", () => {
  const text = sanitizeSpaceLedger(raw, "macos-15", run)
  const lines = text.trimEnd().split("\n")
  expect(lines).toHaveLength(10)
  expect(lines.slice(1).every((line) => line.split("\t").slice(3).every((cell) => cell === run || cell === "MEASURED_CONFIRM"))).toBe(true)
})

test("safe Spaces ledger rejects incomplete, duplicate and wrong-image data", () => {
  expect(() => sanitizeSpaceLedger(raw.replace("space-visit-activate", "missing"), "macos-15", run)).toThrow()
  expect(() => sanitizeSpaceLedger(`${raw}${raw.split("\n")[1]}\n`, "macos-15", run)).toThrow()
  expect(() => sanitizeSpaceLedger(raw.replaceAll("macos-15", "macos-26"), "macos-15", run)).toThrow("wrong image")
})

test("baseline is explicitly all UNMEASURED and bun eval receives argv after --eval", async () => {
  const baseline = unmeasuredBaseline("macos-15", run)
  expect(baseline).toContain("\tUNMEASURED\tUNMEASURED_PRECONDITION\t")
  const proc = Bun.spawn([process.execPath, "--eval", "process.stdout.write(process.argv.slice(1).join('|'))", "first.tsv", "second.tsv"], { stdout: "pipe" })
  expect(await new Response(proc.stdout).text()).toBe("first.tsv|second.tsv")
  expect(await proc.exited).toBe(0)
})

test("workflow saves the TSV before rejecting unmeasured rows or baseline drift", () => {
  const step = spacesLiveStep()
  expect(step.indexOf("Upload sanitized Spaces ledger")).toBeGreaterThan(step.indexOf("grep -q"))
  expect(step).toContain("Spaces ledger drifted from the honest UNMEASURED baseline")
  expect(step).toContain("Spaces ledger contains UNMEASURED evidence")
})
