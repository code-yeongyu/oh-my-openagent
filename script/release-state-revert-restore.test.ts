/// <reference types="bun-types" />

import { describe, expect, test } from "bun:test"
import { fragment, log, releaseRepo } from "./fixtures/release-reconciler"
import { POSIX_WORKFLOW_ONLY } from "./fixtures/workflow-shell"

function buildRevertedReleaseRepo() {
  const f = releaseRepo("5.1.173")
  f.add(17570)
  const stamp174 = f.cut("5.1.174")
  f.land(stamp174)
  f.add(17575)
  f.add(17580)
  f.add(17585)
  const stamp175 = f.cut("5.1.175")
  f.add(17490)
  f.land(stamp175)
  const landed175 = f.g("rev-parse", "HEAD")
  const stamp176 = f.cut("5.1.176")
  f.g("revert", "-m", "1", "--no-edit", landed175)
  const revertSha = f.g("rev-parse", "HEAD")
  f.add(17590)
  return { f, stamp174, stamp175, stamp176, landed175, revertSha }
}

describe.skipIf(POSIX_WORKFLOW_ONLY)("projectRelease byte-exact revert/restore cancellation (#17589)", () => {
  test("#given a published v5.1.175 landing was reverted and then restored byte-for-byte alongside a new fragment #when refresh-release-state runs #then v5.1.176 lands cleanly consuming only its own fragment", () => {
    const { f, stamp176, revertSha } = buildRevertedReleaseRepo()
    f.g("revert", "--no-commit", revertSha)
    f.put(fragment(17591), "Fixed auto-revert boundary and release-state revert/restore cancellation.\n")
    f.commit("fix(release): protect release landings and restore v5.1.175")
    const base = f.sync(f.start)

    const run = f.wake(["v5.1.173", "v5.1.174", "v5.1.175", "v5.1.176"])
    run.step("generate")
    const calls = run.finish()
    const head = f.open("v5.1.176").head.sha

    expect(calls).toContain("pr create --base dev --head release/v5.1.176-source-state --title release: v5.1.176")
    expect(f.g("show", "-s", "--format=%P", head)).toBe(`${base} ${stamp176}`)
    f.land(head)
    expect(f.g("ls-files", "changes/unreleased").split("\n").sort()).toEqual([fragment(17590), fragment(17591)])
    expect(f.read("CHANGELOG.md")).toContain("## [5.1.176]")
    expect(f.read("CHANGELOG.md")).toContain("## [5.1.175]")
    expect(f.read("CHANGELOG.md")).toContain("Fixed case 17490.")
    expect(f.read(log)).toContain("Case 17490")
    expect(f.changelogGate("v5.1.176", base, head)).toContain("changelog-gate: PASS")
  })

  test("#given the v5.1.175 revert is NOT restored on dev #when refresh-release-state runs #then projection fails closed", () => {
    const { f } = buildRevertedReleaseRepo()
    f.sync(f.start)

    const run = f.wake(["v5.1.173", "v5.1.174", "v5.1.175", "v5.1.176"])
    expect(() => run.step("generate")).toThrow(/unrestored release-state revert/)
    expect(run.calls()).toBe("")
  })

  test("#given the restore alters one byte of CHANGELOG.md #when refresh-release-state runs #then projection fails closed", () => {
    const { f, revertSha } = buildRevertedReleaseRepo()
    f.g("revert", "--no-commit", revertSha)
    f.put("CHANGELOG.md", `${f.read("CHANGELOG.md")}\n<!-- stray edit -->\n`)
    f.commit("fix: imperfect restore with stray CHANGELOG edit")
    f.sync(f.start)

    const run = f.wake(["v5.1.173", "v5.1.174", "v5.1.175", "v5.1.176"])
    expect(() => run.step("generate")).toThrow(/unexpected release-note change: CHANGELOG\.md/)
    expect(run.calls()).toBe("")
  })

  test("#given the restore leaves a resurrected fragment behind #when refresh-release-state runs #then projection fails closed", () => {
    const { f, revertSha } = buildRevertedReleaseRepo()
    const resurrected = f.read(fragment(17575))
    f.g("revert", "--no-commit", revertSha)
    f.put(fragment(17575), resurrected)
    f.commit("fix: partial restore leaving 17575 behind")
    f.sync(f.start)

    const run = f.wake(["v5.1.173", "v5.1.174", "v5.1.175", "v5.1.176"])
    expect(() => run.step("generate")).toThrow(/unexpected release-note change: changes\/unreleased\/17575\.md/)
    expect(run.calls()).toBe("")
  })

  test("#given an intervening commit tampers with a resurrected fragment during the revert window #when refresh-release-state runs #then projection fails closed", () => {
    const { f, landed175 } = buildRevertedReleaseRepo()
    f.put(fragment(17575), "Tampered fragment content.\n")
    f.commit("chore: tamper with resurrected fragment")
    f.g("checkout", landed175, "--", "CHANGELOG.md", log)
    f.g("rm", "-f", fragment(17575), fragment(17580), fragment(17585))
    f.commit("fix: restore after tamper")
    f.sync(f.start)

    const run = f.wake(["v5.1.173", "v5.1.174", "v5.1.175", "v5.1.176"])
    expect(() => run.step("generate")).toThrow(/changes\/unreleased\/17575\.md/)
    expect(run.calls()).toBe("")
  })
})
