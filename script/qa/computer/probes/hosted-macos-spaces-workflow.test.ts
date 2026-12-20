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
  expect(step).toContain("ledger retained only in runner temp")
  expect(step).not.toMatch(/actions\/upload-artifact|observations\.\$\{\{/)
  expect(step).not.toMatch(/\b(?:sudo|tccutil|sqlite3|insertProbeRows|deleteProbeRows)\b/)
})

test("the existing generic live route remains separate", () => {
  expect(workflow).toContain("if: inputs.probe == 'live'")
  expect(workflow).toContain("hosted-macos-live.ts --out")
  expect(spacesLiveStep()).not.toContain("hosted-macos-live.ts")
})
