import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"

// Source contracts only: never launch the interactive probe from a unit test.
const smoke = readFileSync(new URL("./interactive-desktop-smoke.ps1", import.meta.url), "utf8")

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
    readFileSync(new URL("../../../../.github/workflows/computer-live-windows-lease.yml", import.meta.url), "utf8"),
  ),
)
const jobs = object(workflow.jobs)
const leaseSteps = objects(object(jobs.lease).steps)
const ledgerSteps = objects(object(jobs.ledger).steps)

function stepById(steps: readonly Record<string, unknown>[], id: string): Record<string, unknown> {
  const step = steps.find((candidate) => text(candidate.id) === id)
  if (!step) throw new Error(`missing workflow step #${id}`)
  return step
}

test("foreground refusal or an occluded button cannot fall through to cursor movement", () => {
  expect(smoke).toContain("$($button.Handle.ToInt64())")
  expect(smoke).toContain("GetWindowThreadProcessId(form, out owner) != 0 && owner == childId")
  expect(smoke).toContain("GetAncestor(button, GA_ROOT) == form && hit == button && foreground == form")
  expect(smoke).toMatch(/while \(!Ready\(out detail\)\) \{\s*if \(timer\.ElapsedMilliseconds >= 3000\) throw/)
  expect(smoke).toContain("if (!Ready(out detail)) throw")
  expect(smoke).toMatch(/while \(!Ready\(out detail\)\) \{[\s\S]*?\}\s*if \(!SetCursorPos\(aim\.X, aim\.Y\)\) throw/)
  expect(smoke).not.toContain('RequireReady("before move")')
  expect(smoke).not.toMatch(/AttachThreadInput|AllowSetForegroundWindow|SendKeys|PerformClick|PostMessage/)
})

test("cursor drift, focus loss or a new overlay blocks the only input batch; delivery still needs UIA", () => {
  expect(smoke).toMatch(/if \(!GetCursorPos\(out cursor\) \|\| cursor\.X != aim\.X \|\| cursor\.Y != aim\.Y\) throw/)
  expect(smoke).toMatch(/RequireReady\("before click"\);\s*return SendInput\(2,/)
  // declaration, the click, and the move by nothing that lets Windows raise the window
  expect(smoke.match(/SendInput\(/g)).toHaveLength(3)
  expect(smoke.match(/dwFlags = 0x000[24]/g)).toHaveLength(2)
  expect(smoke).toMatch(/INPUT\[\] still = \{ new INPUT \{ mi = new MOUSEINPUT \{ dwFlags = 0x0001 \} \} \};/)
  expect(smoke).toMatch(/TakeInputTurn\(\) -ne 1\) \{ throw [^}]*\}\s*\$raised = \[SmokeInput\]::SetForegroundWindow/)
  expect(smoke).toContain("if ($sent -ne 2)")
  expect(smoke).toContain("Read-ChildLine $child 'clicked'")
  expect(smoke).toContain("if ($after -ne 'clicked')")
})

test("the lease job ends the first sign-in screen of the ARM64 image before its preflight", () => {
  const clear = leaseSteps.findIndex((step) => text(step.run).includes("clear-first-sign-in.ps1"))
  expect(clear).toBeGreaterThanOrEqual(0)
  expect(text(leaseSteps[clear]?.if)).toBe("matrix.runner == 'windows-11-arm'")
  expect(clear).toBeLessThan(leaseSteps.findIndex((step) => text(step.id) === "preflight"))
})

test("failed preflight retains diagnostics separately, never claims a facts artifact or a successful ledger", () => {
  const preflight = stepById(leaseSteps, "preflight")
  expect(text(stepById(leaseSteps, "collect").if)).toBe("success() && steps.preflight.outcome == 'success'")
  expect(text(preflight.run)).toMatch(/catch \{[\s\S]*Set-Content[\s\S]*throw/)
  expect(preflight["continue-on-error"]).toBeUndefined()
  const uploads = leaseSteps.filter((step) => text(step.uses).startsWith("actions/upload-artifact"))
  expect(uploads).toHaveLength(2)
  expect(text(uploads[0]?.if)).toContain("steps.preflight.outcome == 'failure'")
  expect(text(object(uploads[0]?.with).name)).toStartWith("windows-lease-preflight-")
  expect(text(uploads[1]?.if)).toContain("steps.preflight.outcome == 'success'")
  expect(text(leaseSteps.at(-1)?.run)).toContain("UNMEASURED")
  const requireBoth = ledgerSteps.find((step) => text(step.run).includes('test "$LEASE_RESULT" = success'))
  expect(requireBoth).toBeDefined()
  expect(text(requireBoth?.if)).toBe("always()")
})

test("ledger upload retains evidence on the preflight-failure path", () => {
  const uploadIndex = ledgerSteps.findIndex((step) => text(step.name) === "Retain ledger before checking for drift")
  expect(uploadIndex).toBeGreaterThanOrEqual(0)
  const upload = ledgerSteps[uploadIndex] ?? {}
  expect(text(upload.if)).toBe("always()")
  expect(text(upload.uses)).toStartWith("actions/upload-artifact@")
  expect(object(upload.with)).toEqual({
    name: "windows-lease-ledger",
    path: `\${{ runner.temp }}/lease.tsv`,
    "if-no-files-found": "error",
  })
  const requireBothIndex = ledgerSteps.findIndex((step) => text(step.run).includes('test "$LEASE_RESULT" = success'))
  expect(uploadIndex).toBeLessThan(requireBothIndex)
})
