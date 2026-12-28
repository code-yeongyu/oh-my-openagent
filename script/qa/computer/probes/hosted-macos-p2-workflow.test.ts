import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"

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
    readFileSync(join(import.meta.dir, "../../../../.github/workflows/computer-p2-pid-route.yml"), "utf8"),
  ),
)
const probeJob = object(object(workflow.jobs).probe)
const compareJob = object(object(workflow.jobs).compare)
const probeSteps = objects(probeJob.steps)
const compareSteps = objects(compareJob.steps)

function stepNamed(steps: readonly Record<string, unknown>[], name: string): Record<string, unknown> {
  const step = steps.find((candidate) => text(candidate.name) === name)
  expect(step).toBeDefined()
  return step ?? {}
}

test("the probe workflow requires the three-line allowlisted TSV ledger", () => {
  const probe = stepNamed(probeSteps, "Run isolated fixture-only PID route")
  const script = text(probe.run)
  expect(script).toContain(
    'bun script/qa/computer/probes/hosted-macos-p2-pid-route.ts > "$RUNNER_TEMP/p2-pid-route.tsv"',
  )
  expect(script).toContain('test "$(wc -l < "$RUNNER_TEMP/p2-pid-route.tsv")" -eq 3')
  expect(object(probe.env)).toEqual({
    PROBE_IMAGE: `\${{ matrix.os }}`,
    P2_OUT: `\${{ runner.temp }}/p2-pid-route`,
  })
})

test("workflow uploads only allowlisted TSV artifacts and compares the checked-in baseline", () => {
  const uploads = [...probeSteps, ...compareSteps].filter((step) =>
    text(step.uses).startsWith("actions/upload-artifact"),
  )
  expect(uploads).toHaveLength(2)
  for (const step of uploads) {
    const uploadPath = text(object(step.with).path)
    expect(uploadPath.endsWith(".tsv")).toBe(true)
    expect(uploadPath).not.toContain(".json")
    expect(text(object(step.with)["if-no-files-found"])).toBe("error")
  }
  const probeUpload = stepNamed(probeSteps, "Upload allowlisted verdict TSV")
  expect(text(object(probeUpload.with).path)).toBe(`\${{ runner.temp }}/p2-pid-route/*.tsv`)
  const compare = stepNamed(compareSteps, "Merge and compare truthful baseline")
  expect(text(compare.run)).toContain(
    "hosted-macos-p2-baseline.ts script/qa/computer/probes/hosted-macos-p2-baseline.tsv fragments/*/*.tsv > fresh.tsv",
  )
  const compareUpload = stepNamed(compareSteps, "Upload merged allowlisted TSV")
  expect(text(object(compareUpload.with).path)).toBe("fresh.tsv")
})
