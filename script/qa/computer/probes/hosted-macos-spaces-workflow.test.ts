import { expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { LEDGER_HEADER, parseLedger } from "./hosted-macos-live-ledger.ts"
import { SPACE_ROWS } from "./hosted-macos-spaces-grade.ts"
import { sanitizeSpaceLedger } from "./hosted-macos-spaces-safe-ledger.ts"

function object(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value))
    : {}
}

function text(value: unknown): string {
  return typeof value === "string" ? value : ""
}

function objects(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.map(object) : []
}

const workflow = object(
  Bun.YAML.parse(
    readFileSync(join(import.meta.dir, "../../../../.github/workflows/computer-live-macos-probe.yml"), "utf8"),
  ),
)
const probeJob = object(object(workflow.jobs).probe)
const steps = objects(probeJob.steps)
const SPACES_STEP = "Probe live Spaces placement (manual opt-in, sanitized TSV artifact only)"
const SPACES_UPLOAD = "Upload sanitized Spaces ledger"
const LEDGER_OPTIONS = "(inputs.probe == 'spaces-live' || inputs.probe == 'lease-space-visit')"
const LIVE_STEP = "Probe live accessibility, input and capture"

function stepIndex(name: string): number {
  const index = steps.findIndex((step) => text(step.name) === name)
  expect(index).toBeGreaterThanOrEqual(0)
  return index
}

function step(name: string): Record<string, unknown> {
  return steps[stepIndex(name)] ?? {}
}

test("Spaces live probe is a manual-only macOS 15/26 opt-in with sanitized runner output", () => {
  const inputs = object(object(object(workflow.on).workflow_dispatch).inputs)
  expect(object(inputs.probe).options).toEqual([
    "live",
    "spaces",
    "spaces-live",
    "space-placement",
    "off-space-capture",
    "ax-press-off-space",
    "lease-space-visit",
    "input-guard",
    "presence",
    "app-open-background",
  ])
  expect(object(object(probeJob.strategy).matrix).os).toEqual(["macos-15", "macos-26"])
  const probe = step(SPACES_STEP)
  expect(text(probe.if)).toBe(`github.event_name == 'workflow_dispatch' && ${LEDGER_OPTIONS}`)
  const script = text(probe.run)
  expect(script).toContain("hosted-macos-spaces.ts --live")
  expect(script).not.toContain("observations.${{")
  expect(script).not.toMatch(/\b(?:sudo|tccutil|sqlite3|insertProbeRows|deleteProbeRows)\b/)
  const upload = step(SPACES_UPLOAD)
  expect(stepIndex(SPACES_STEP)).toBeLessThan(stepIndex(SPACES_UPLOAD))
  expect(text(upload.if)).toBe(`always() && github.event_name == 'workflow_dispatch' && ${LEDGER_OPTIONS}`)
  expect(text(object(upload.with).path)).toBe(
    `\${{ runner.temp }}/p1-spaces-live-ledger-*/spaces.\${{ matrix.os }}.tsv`,
  )
})

test("the backend's legs on the Spaces fixture are manual-only and run after a drifted ledger", () => {
  const accept = step("Accept the backend on the Spaces fixture (manual opt-in)")
  expect(text(accept.if)).toBe(
    "!cancelled() && github.event_name == 'workflow_dispatch' && (inputs.probe == 'space-placement' || inputs.probe == 'off-space-capture' || inputs.probe == 'lease-space-visit')",
  )
  expect(object(accept.env)).toEqual({ PROBE: "$" + "{{ inputs.probe }}", PROBE_IMAGE: "$" + "{{ matrix.os }}" })
})

test("the backend's off-Space press leg is manual-only", () => {
  const accept = step("Accept the backend's off-Space accessibility press (manual opt-in)")
  expect(text(accept.if)).toBe("github.event_name == 'workflow_dispatch' && inputs.probe == 'ax-press-off-space'")
  expect(object(accept.env).PROBE_IMAGE).toBe("$" + "{{ matrix.os }}")
})

test("the input guard's real input is posted on a manual dispatch only", () => {
  const guard = step("Withhold real input under the lease input guard")
  expect(text(guard.if)).toBe("github.event_name == 'workflow_dispatch' && inputs.probe == 'input-guard'")
})

test("the background-open leg is manual-only", () => {
  const accept = step("Accept opening an application in the background (manual opt-in)")
  expect(text(accept.if)).toBe("github.event_name == 'workflow_dispatch' && inputs.probe == 'app-open-background'")
  expect(object(accept.env)).toEqual({ PROBE_IMAGE: "$" + "{{ matrix.os }}" })
})

test("the existing generic live route remains separate", () => {
  const live = step(LIVE_STEP)
  expect(text(live.if)).toBe("inputs.probe == 'live'")
  expect(text(live.run)).toContain("hosted-macos-live.ts --out")
  expect(text(step(SPACES_STEP).run)).not.toContain("hosted-macos-live.ts")
})

const run = "https://github.com/code-yeongyu/oh-my-openagent/actions/runs/123/attempts/1"
const raw = `${[LEDGER_HEADER, ...SPACE_ROWS.map((id) => `${id}\tmacos-15\tCONFIRMS\tuntrusted detail\tignored`)].join("\n")}\n`

test("safe Spaces ledger retains exactly one row per question with fixed reason codes and public run link", () => {
  const safe = sanitizeSpaceLedger(raw, "macos-15", run)
  const lines = safe.trimEnd().split("\n")
  expect(lines).toHaveLength(SPACE_ROWS.length + 1)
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

test("versioned measured baselines parse alike on LF and CRLF checkouts", () => {
  for (const image of ["macos-15", "macos-26"]) {
    const baseline = readFileSync(join(import.meta.dir, `hosted-macos-spaces-baseline.${image}.tsv`), "utf8")
    const normalized = baseline.replaceAll("\r\n", "\n")
    const rows = parseLedger(normalized, SPACE_ROWS)
    expect(parseLedger(baseline, SPACE_ROWS)).toEqual(rows)
    expect(parseLedger(normalized.replaceAll("\n", "\r\n"), SPACE_ROWS)).toEqual(rows)
    expect(rows.map((row) => row.question)).toEqual([...SPACE_ROWS])
    // No hosted run has reached the desktop the return starts from, so its row claims nothing yet.
    const unmeasured = rows.filter((row) => row.verdict === "UNMEASURED")
    expect(unmeasured.map((row) => row.question)).toEqual(["space-return-activate"])
    const measured = rows.filter((row) => row.verdict !== "UNMEASURED")
    expect(
      measured.every(
        (row) =>
          row.image === image &&
          row.evidence.startsWith("MEASURED_") &&
          row.rerun.includes("/actions/runs/50691347772/"),
      ),
    ).toBe(true)
  }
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
    expect(readFileSync(output, "utf8").trimEnd().split("\n")).toHaveLength(SPACE_ROWS.length + 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("ledger parser rejects malformed headers and extra columns", () => {
  expect(() => parseLedger(`${LEDGER_HEADER}\rX\n`, SPACE_ROWS)).toThrow(`ledger header must be "${LEDGER_HEADER}"`)
  expect(() =>
    parseLedger(`${LEDGER_HEADER}\r\n${SPACE_ROWS[0]}\tmacos-15\tCONFIRMS\tevidence\trerun\textra\r\n`, SPACE_ROWS),
  ).toThrow("expected 5 cells")
})

test("workflow saves the exact sanitized TSV path before rejecting drift", () => {
  const script = text(step(SPACES_STEP).run)
  expect(script).toContain("Spaces ledger drifted from the versioned measured baseline")
  expect(script).toContain("Spaces ledger contains UNMEASURED evidence")
  const probeImage = "$" + "{PROBE_IMAGE}"
  expect(script).toContain(`hosted-macos-spaces-baseline.${probeImage}.tsv`)
  expect(script).toContain('safe=$(mktemp -d "$RUNNER_TEMP/p1-spaces-live-ledger-XXXXXX")')
  const lines = script.split("\n")
  const saved = lines.findIndex((line) => line.includes("writeFileSync(output, sanitizeSpaceLedger(raw, image, link))"))
  const rejected = lines.findIndex((line) => line.includes("grep -q"))
  expect(saved).toBeGreaterThanOrEqual(0)
  expect(saved).toBeLessThan(rejected)
  expect(script).not.toContain("unmeasuredBaseline")
  expect(stepIndex(SPACES_STEP)).toBeLessThan(stepIndex(SPACES_UPLOAD))
})
