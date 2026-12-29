/// <reference types="bun-types" />

import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { fragment } from "./fixtures/release-reconciler"
import { createCorpusRepo } from "./fixtures/reg007-corpus-helpers"
import { POSIX_WORKFLOW_ONLY } from "./fixtures/workflow-shell"

describe.skipIf(POSIX_WORKFLOW_ONLY)("release-state landing planner first-parent pin walk", () => {
  test("#given a pin that is the second parent of a dev merge carrying the previous release #when the planner projects the next release #then it walks from the merge that brought the pin in and lands every remaining fragment once", () => {
    const f = createCorpusRepo("5.1.201")
    f.add(1)
    const previous = f.cut("5.1.202")
    f.g("switch", "-q", "-c", "pin", previous)
    const pin = f.add(2)
    f.g("switch", "-q", "dev")
    f.g("switch", "-q", "-c", "older-a", "dev")
    f.add(3)
    f.g("switch", "-q", "dev")
    f.g("merge", "-q", "--no-ff", "-m", "Merge older a", "older-a")
    f.g("switch", "-q", "-c", "older-b", "dev")
    f.add(4)
    f.g("switch", "-q", "dev")
    f.g("merge", "-q", "--no-ff", "-m", "Merge older b", "older-b")
    f.g("merge", "-q", "--no-ff", "-m", "Merge pull request #18175 from snapshot", "pin")
    const base = f.g("rev-parse", "HEAD")
    const [firstParent, secondParent] = f.g("show", "-s", "--format=%P", base).split(" ")
    expect(secondParent).toBe(pin)
    expect(firstParent).not.toBe(pin)
    expect(f.g("show", `${firstParent}:CHANGELOG.md`)).not.toContain("## [5.1.202]")
    expect(f.g("show", `${pin}:CHANGELOG.md`)).toContain("## [5.1.202]")
    f.sync(f.start)
    const admitted = f.admitWithEnv(pin, { RELEASE_CHANNEL: "beta" })
    expect(admitted.status, `${admitted.stdout}${admitted.stderr}`).toBe(0)

    f.g("switch", "-q", "--detach", pin)
    const stamp = f.cut("5.1.203")
    f.g("switch", "-q", "dev")
    f.sync(f.start)
    const run = f.wake(["v5.1.201", "v5.1.202", "v5.1.203"])

    const generated = run.step("generate")
    const calls = run.finish()

    const head = f.open("v5.1.203").head.sha
    expect(generated).toContain("Generated v5.1.203 landing")
    expect(calls).toContain("pr create --base dev --head release/v5.1.203-source-state --title release: v5.1.203")
    expect(f.g("show", "-s", "--format=%P", head)).toBe(`${base} ${stamp}`)
    f.land(head)
    expect(f.read("CHANGELOG.md")).toContain("## [5.1.203]")
    expect(f.read("CHANGELOG.md")).toContain("## [5.1.202]")
    expect(f.read("CHANGELOG.md").split("Fixed case 1.")).toHaveLength(2)
    expect(f.read("CHANGELOG.md").split("Fixed case 2.")).toHaveLength(2)
    expect(f.g("ls-files", "changes/unreleased").split("\n").sort()).toEqual([fragment(3), fragment(4)])
    expect(f.changelogGate("v5.1.203", base, head)).toContain("changelog-gate: PASS")
  })

  test("#given one broken candidate and one landable candidate #when the planner runs #then the broken candidate is isolated, the landable candidate lands, and a later run still ends red for the broken candidate", () => {
    const f = createCorpusRepo("5.1.201")
    f.add(1)
    f.cut("5.1.204-beta.1")
    f.put("CHANGELOG.md", "# Releases\n\n## [Unreleased]\n\n## [5.1.299] - 2026-12-20\n\nFake.\n")
    f.commit("docs: a changelog heading with no release tag")
    f.cut("5.1.203")
    f.sync(f.start)
    const run = f.wake(["v5.1.201", "v5.1.203", "v5.1.204-beta.1"])

    const generated = run.step("generate")
    const calls = run.finish()

    expect(generated).toContain("::warning::Isolating broken beta v5.1.204-beta.1")
    expect(generated).toContain("Generated v5.1.203 landing")
    expect(calls).toContain("pr create --base dev --head release/v5.1.203-source-state --title release: v5.1.203")
    const plan = JSON.parse(readFileSync(join(run.output, "plan.json"), "utf8"))
    expect(plan.selected.tag).toBe("v5.1.203")
    expect(plan.isolated).toEqual(expect.arrayContaining([expect.objectContaining({ tag: "v5.1.204-beta.1" })]))

    f.land(f.open("v5.1.203").head.sha)
    f.sync(f.start)
    const red = f.wake(["v5.1.201", "v5.1.204-beta.1"])
    expect(() => red.step("generate")).toThrow(/Isolating broken beta v5\.1\.204-beta\.1/)
  })
})
