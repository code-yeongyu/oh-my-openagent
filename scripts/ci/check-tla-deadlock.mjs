#!/usr/bin/env node
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"

// #17401: Review Evidence installs the real checker separately from the ordinary Node tests.
test("only models that opt in report a terminal state as a deadlock", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "review-deadlock-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const spec = join(dir, "terminal.tla.ts")
  const manifest = join(dir, "manifest.json")
  const report = join(dir, "report.json")
  writeFileSync(
    spec,
    `
let stops = 0
export function stop() {
  if (stops > 0) return
  stops++
}
export const stopOnce = () => stops <= 1
`,
  )
  const models = [
    { id: "enabled", spec, watch: [], checkDeadlock: true },
    { id: "disabled", spec, watch: [], checkDeadlock: false },
    { id: "default", spec, watch: [] },
  ]
  writeFileSync(manifest, JSON.stringify({ version: 1, models }))
  const result = spawnSync(
    process.execPath,
    ["scripts/ci/review-evidence.mjs", "--all", "--manifest", manifest, "--out-json", report],
    { encoding: "utf8", env: { ...process.env, GITHUB_STEP_SUMMARY: "" } },
  )
  assert.ifError(result.error)
  assert.equal(result.status, 1, result.stderr || result.stdout)
  const { tla } = JSON.parse(readFileSync(report, "utf8"))
  const [enabled, disabled, omitted] = tla.models
  assert.equal(enabled.status, "violation", enabled.error)
  assert.equal(enabled.violation.kind, "deadlock")
  assert.deepEqual(
    enabled.violation.trace.map((step) => step.action),
    ["Init", "stop"],
  )
  assert.equal(disabled.status, "pass", disabled.error)
  assert.equal(omitted.status, "pass", omitted.error)
})
