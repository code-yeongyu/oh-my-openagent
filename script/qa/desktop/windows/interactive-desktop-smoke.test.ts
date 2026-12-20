import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"

// Source contracts only: never launch the interactive probe from a unit test.
const smoke = readFileSync(new URL("./interactive-desktop-smoke.ps1", import.meta.url), "utf8")
type Step = {
  id?: string
  uses?: string
  run?: string
  if?: string
  with?: { name: string }
  "continue-on-error"?: boolean
}
const workflow = Bun.YAML.parse(
  readFileSync(new URL("../../../../.github/workflows/computer-live-windows-lease.yml", import.meta.url), "utf8"),
) as { jobs: Record<"lease" | "ledger", { steps: Step[] }> }

test("foreground refusal or an occluded button cannot fall through to cursor movement", () => {
  expect(smoke).toContain("$($button.Handle.ToInt64())")
  expect(smoke).toContain("GetWindowThreadProcessId(form, out owner) != 0 && owner == childId")
  expect(smoke).toContain("GetAncestor(button, GA_ROOT) == form && hit == button && foreground == form")
  expect(smoke).toMatch(/while \(!Ready\(out detail\)\) \{\s*if \(timer.ElapsedMilliseconds >= 3000\) throw/)
  expect(smoke).toContain("if (!Ready(out detail)) throw")
  expect(smoke).toMatch(/RequireReady\("before move"\);\s*if \(!SetCursorPos\(aim.X, aim.Y\)\) throw/)
  expect(smoke).not.toMatch(/AttachThreadInput|AllowSetForegroundWindow|SendKeys|PerformClick|PostMessage/)
})

test("cursor drift, focus loss or a new overlay blocks the only input batch; delivery still needs UIA", () => {
  expect(smoke).toMatch(/if \(!GetCursorPos\(out cursor\) \|\| cursor.X != aim.X \|\| cursor.Y != aim.Y\) throw/)
  expect(smoke).toMatch(/RequireReady\("before click"\);\s*return SendInput\(2,/)
  expect(smoke.match(/SendInput\(/g)).toHaveLength(2) // declaration and call
  expect(smoke).toContain("if ($sent -ne 2)")
  expect(smoke).toContain("Read-ChildLine $child 'clicked'")
  expect(smoke).toContain("if ($after -ne 'clicked')")
})

test("failed preflight retains diagnostics separately, never claims a facts artifact or a successful ledger", () => {
  const steps = workflow.jobs.lease.steps
  const preflight = steps.find((step) => step.id === "preflight")
  if (!preflight) throw new Error("missing preflight")
  expect(steps.find((step) => step.id === "collect")?.if).toBe("success() && steps.preflight.outcome == 'success'")
  expect(preflight.run).toMatch(/catch \{[\s\S]*Set-Content[\s\S]*throw/)
  expect(preflight["continue-on-error"]).toBeUndefined()
  const uploads = steps.filter((step) => step.uses?.startsWith("actions/upload-artifact"))
  expect(uploads[0].if).toContain("steps.preflight.outcome == 'failure'")
  expect(uploads[0].with?.name).toStartWith("windows-lease-preflight-")
  expect(uploads[1].if).toContain("steps.preflight.outcome == 'success'")
  expect(steps.at(-1)?.run).toContain("UNMEASURED")
  expect(workflow.jobs.ledger.steps.some((step) => step.run?.includes('test "$LEASE_RESULT" = success'))).toBe(true)
})
