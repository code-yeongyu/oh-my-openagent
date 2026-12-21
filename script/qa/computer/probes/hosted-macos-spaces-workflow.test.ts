import { expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { sanitizeSpaceLedger } from "./hosted-macos-spaces-safe-ledger.ts"
import { LEDGER_HEADER, parseLedger } from "./hosted-macos-live-ledger.ts"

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
  expect(
    lines.slice(1).every((line) =>
      line
        .split("\t")
        .slice(3)
        .every((cell) => cell === run || cell === "MEASURED_CONFIRM"),
    ),
  ).toBe(true)
})

test("UNMEASURED grader reasons remain fixed and suffix-free", () => {
  const noSpace = raw.replaceAll("CONFIRMS\tuntrusted detail", "UNMEASURED\tno_second_space: raw details")
  const targetStillVisible = raw.replaceAll(
    "CONFIRMS\tuntrusted detail",
    "UNMEASURED\ttarget_on_current_space: raw details",
  )
  expect(sanitizeSpaceLedger(noSpace, "macos-15", run)).toContain("\tUNMEASURED\tno_second_space\t")
  expect(sanitizeSpaceLedger(targetStillVisible, "macos-15", run)).toContain("\tUNMEASURED\ttarget_on_current_space\t")
  expect(sanitizeSpaceLedger(noSpace, "macos-15", run)).not.toContain("raw details")
})

test("safe Spaces ledger rejects incomplete, duplicate and wrong-image data", () => {
  expect(() => sanitizeSpaceLedger(raw.replace("space-visit-activate", "missing"), "macos-15", run)).toThrow()
  expect(() => sanitizeSpaceLedger(`${raw}${raw.split("\n")[1]}\n`, "macos-15", run)).toThrow()
  expect(() => sanitizeSpaceLedger(raw.replaceAll("macos-15", "macos-26"), "macos-15", run)).toThrow("wrong image")
})

test("versioned measured baseline and bun eval receive argv after --eval", async () => {
  for (const image of ["macos-15", "macos-26"]) {
    const baseline = readFileSync(join(import.meta.dir, `hosted-macos-spaces-baseline.${image}.tsv`), "utf8")
    const normalized = baseline.replaceAll("\r\n", "\n")
    const rows = parseLedger(normalized, ids)
    expect(parseLedger(baseline, ids)).toEqual(rows)
    expect(parseLedger(normalized.replaceAll("\n", "\r\n"), ids)).toEqual(rows)
    expect(rows).toHaveLength(9)
    expect(
      rows.every(
        (row) =>
          row.image === image &&
          row.evidence.startsWith("MEASURED_") &&
          row.rerun.includes("/actions/runs/50691347772/"),
      ),
    ).toBe(true)
  }
  const proc = Bun.spawn(
    [process.execPath, "--eval", "process.stdout.write(process.argv.slice(1).join('|'))", "first.tsv", "second.tsv"],
    { stdout: "pipe" },
  )
  expect(await new Response(proc.stdout).text()).toBe("first.tsv|second.tsv")
  expect(await proc.exited).toBe(0)
})

test("portable replay runs the sanitizer with fixture input", async () => {
  const dir = mkdtempSync(join(tmpdir(), "spaces ledger test-"))
  const input = join(dir, "input.tsv")
  const output = join(dir, "output.tsv")
  writeFileSync(input, raw)
  const script = `import { readFileSync, writeFileSync } from "node:fs"; import { sanitizeSpaceLedger } from "./script/qa/computer/probes/hosted-macos-spaces-safe-ledger.ts"; writeFileSync(process.argv[2], sanitizeSpaceLedger(readFileSync(process.argv[1], "utf8"), "macos-15", "${run}"))`
  const proc = Bun.spawn([process.execPath, "--eval", script, input, output], {
    cwd: join(import.meta.dir, "../../../.."),
    stdout: "pipe",
    stderr: "pipe",
  })
  const [status, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ])
  try {
    expect(status).toBe(0)
    expect(stdout).toBe("")
    expect(stderr).toBe("")
    expect(readFileSync(output, "utf8").trimEnd().split("\n")).toHaveLength(10)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("ledger parser rejects malformed headers and extra columns", () => {
  expect(() => parseLedger(`${LEDGER_HEADER}\rX\n`, ids)).toThrow(`ledger header must be "${LEDGER_HEADER}"`)
  expect(() =>
    parseLedger(`${LEDGER_HEADER}\r\n${ids[0]}\tmacos-15\tCONFIRMS\tevidence\trerun\textra\r\n`, ids),
  ).toThrow("expected 5 cells")
})

test("workflow saves the exact sanitized TSV path before rejecting drift", () => {
  const step = spacesLiveStep()
  expect(step.indexOf("Upload sanitized Spaces ledger")).toBeGreaterThan(step.indexOf("grep -q"))
  expect(step).toContain("Spaces ledger drifted from the versioned measured baseline")
  expect(step).toContain("Spaces ledger contains UNMEASURED evidence")
  const probeImage = "$" + "{PROBE_IMAGE}"
  expect(step).toContain(`hosted-macos-spaces-baseline.${probeImage}.tsv`)
  expect(step).toContain('safe=$(mktemp -d "$RUNNER_TEMP/p1-spaces-live-ledger-XXXXXX")')
  const gha = "$" + "{{"
  expect(step).toContain(`path: ${gha} runner.temp }}/p1-spaces-live-ledger-*/spaces.${gha} matrix.os }}.tsv`)
  expect(step).not.toContain("unmeasuredBaseline")
})
