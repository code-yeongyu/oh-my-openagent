/// <reference types="bun-types" />

import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { fragment, log } from "./fixtures/release-reconciler"
import { createCorpusRepo } from "./fixtures/reg007-corpus-helpers"
import { POSIX_WORKFLOW_ONLY } from "./fixtures/workflow-shell"

describe.skipIf(POSIX_WORKFLOW_ONLY)("release-state landing planner first-parent pin walk", () => {
  test.each(["before", "restored"])(
    "#given a prior landing reverted %s the indirect pin merge #when landing its successor #then missing published history is refused",
    (timing) => {
      const f = createCorpusRepo("1.0.0")
      f.add(1)
      const previous = f.cut("1.0.1")
      f.land(previous)
      const landed = f.g("rev-parse", "HEAD")
      f.g("switch", "-qc", "source", previous)
      const pin = f.add(2)
      f.put("source.txt", "after pin\n")
      f.commit("extend source")
      f.g("switch", "-q", "dev")
      f.g("revert", "-m", "1", "--no-edit", landed)
      if (timing === "restored") f.g("revert", "--no-edit", "HEAD")
      f.g("merge", "-q", "--no-ff", "-m", "merge indirect pin", "source")
      f.g("switch", "-q", "--detach", pin)
      f.cut("1.0.2")
      const base = f.sync(f.start)
      const run = f.wake(["v1.0.0", "v1.0.1", "v1.0.2"])
      if (timing !== "restored") {
        expect(() => run.step("generate")).toThrow(/unrestored release-state revert of v1\.0\.1/)
        expect(run.calls()).toBe("")
      } else {
        expect(run.step("generate")).toContain("Generated v1.0.2 landing")
        run.finish()
        const head = f.open("v1.0.2").head.sha
        expect(f.g("show", `${head}:CHANGELOG.md`)).toContain("## [1.0.1]")
        expect(f.g("ls-tree", "--name-only", head, fragment(1))).toBe("")
        f.land(head)
        expect(f.changelogGate("v1.0.2", base, head)).toContain("changelog-gate: PASS")
      }
    },
  )

  test.each(["retired-beta", "never-landed", "side-only", "inline-text", "archived"])(
    "#given %s predecessor history missing on dev #when landing an indirect successor #then only a heading once on dev is a revert",
    (shape) => {
      const f = createCorpusRepo("1.0.0")
      f.add(1)
      const version = shape === "retired-beta" ? "1.0.1-beta.1" : "1.0.1"
      const previous = f.cut(version)
      if (shape === "retired-beta") f.land(f.cut("1.0.1"))
      if (shape === "archived") {
        f.land(previous)
        f.put("archive.md", f.read("CHANGELOG.md"))
        f.put("CHANGELOG.md", f.g("show", `${f.start}:CHANGELOG.md`) + "\n")
        f.commit("archive previous release headings")
      }
      if (shape === "inline-text") {
        f.put("CHANGELOG.md", f.read("CHANGELOG.md") + `\nExample: ## [${version}] - 2026-12-19\n`)
        f.commit("mention a heading inside prose")
      }
      const devLog = f.read("CHANGELOG.md")
      f.g("switch", "-qc", "source", previous)
      const pin = f.add(2)
      if (shape === "side-only") {
        f.put("CHANGELOG.md", devLog)
        f.commit("remove heading on side branch before merge")
      }
      f.g("switch", "-q", "dev")
      f.add(2)
      f.g("merge", "-q", "--no-ff", "--no-commit", ...(shape === "side-only" ? [] : ["-s", "ours"]), "source")
      f.commit("merge source with dev release state")
      f.g("switch", "-q", "--detach", pin)
      f.cut("1.0.2")
      const base = f.sync(f.start)
      const run = f.wake(["v1.0.0", `v${version}`, "v1.0.2"])
      if (shape === "archived") {
        expect(() => run.step("generate")).toThrow(/unrestored release-state revert of v1\.0\.1/)
      } else {
        expect(run.step("generate")).toContain("Generated v1.0.2 landing")
        run.finish()
        const head = f.open("v1.0.2").head.sha
        f.land(head)
        expect(f.read("CHANGELOG.md")).toContain("## [1.0.2]")
        expect(f.changelogGate("v1.0.2", base, head)).toContain("changelog-gate: PASS")
      }
    },
  )

  test.each(["before", "with"])(
    "#given a pin on a prior tag whose state enters dev %s the pin merge, behind branch updates (#occ17) #when same-day cuts are projected #then only the new cut's fragment lands",
    (landing) => {
      const f = createCorpusRepo("1.0.0")
      f.g("switch", "-qc", "earlier-source")
      f.add(1)
      const previous = f.cut("1.0.1")
      f.g("merge", "-q", "--no-ff", "-m", "ordinary dev merge before prior landing", "earlier-source")
      f.add(3)
      f.add(2)
      f.g("switch", "-qc", "source-pin", previous)
      const pin = f.add(2)
      f.g("switch", "-qc", "source", "dev")
      f.g("merge", "-q", "--no-ff", "-m", "merge pin into source branch", "source-pin")
      f.put("source.txt", "post-pin branch update\n")
      f.commit("update source branch")
      f.g("switch", "-q", "dev")
      if (landing === "before") f.land(previous)
      f.g("switch", "-q", "source")
      f.g("merge", "-q", "--no-ff", "-m", "update source with dev", "dev")
      f.g("switch", "-q", "dev")
      f.g("merge", "-q", "--no-ff", "-m", "merge source containing pin", "source")
      f.add(4)
      f.g("switch", "-q", "--detach", pin)
      const stamp = f.cut("1.0.2")
      const base = f.sync(f.start)
      const run = f.wake(["v1.0.0", "v1.0.1", "v1.0.2"])

      expect(run.step("generate")).toContain("Generated v1.0.2 landing")
      run.finish()

      const head = f.open("v1.0.2").head.sha
      expect(f.g("show", "-s", "--format=%P", head)).toBe(`${base} ${stamp}`)
      f.land(head)
      expect(f.g("ls-files", "changes/unreleased").split("\n").sort()).toEqual([fragment(3), fragment(4)])
      for (const id of [1, 2]) {
        expect(f.read("CHANGELOG.md").split(`Fixed case ${id}.`)).toHaveLength(2)
        expect(f.read(log).split(`Case ${id}`)).toHaveLength(2)
      }
      expect(f.read("CHANGELOG.md")).toContain("## [1.0.1] - 2026-12-19")
      expect(f.read("CHANGELOG.md")).toContain("## [1.0.2] - 2026-12-19")
      expect(f.changelogGate("v1.0.2", base, head)).toContain("changelog-gate: PASS")
    },
  )

  test.each(["first-parent", "side-before-landing", "side-after-landing"])(
    "#given a %s pin #when a prior release and the pin enter dev #then projection preserves the prior release and later fragments",
    (shape) => {
      const f = createCorpusRepo("1.0.0")
      f.add(1)
      const previous = f.cut("1.0.1")
      if (shape !== "side-before-landing") f.land(previous)
      if (shape !== "first-parent") f.g("switch", "-qc", "source")
      const pin = f.add(2)
      if (shape !== "first-parent") {
        f.put("source.txt", "post-pin branch update\n")
        f.commit("update source branch")
        f.g("switch", "-q", "dev")
        f.add(3)
        f.g("merge", "-q", "--no-ff", "-m", "merge source containing pin", "source")
      } else f.add(3)
      if (shape === "side-before-landing") f.land(previous)
      f.add(4)
      f.g("switch", "-q", "--detach", pin)
      const stamp = f.cut("1.0.2")
      const base = f.sync(f.start)
      const run = f.wake(["v1.0.0", "v1.0.1", "v1.0.2"])

      expect(run.step("generate")).toContain("Generated v1.0.2 landing")
      run.finish()

      const head = f.open("v1.0.2").head.sha
      expect(f.g("show", "-s", "--format=%P", head)).toBe(`${base} ${stamp}`)
      f.land(head)
      expect(f.g("ls-files", "changes/unreleased").split("\n").sort()).toEqual([fragment(3), fragment(4)])
      for (const id of [1, 2]) expect(f.read("CHANGELOG.md").split(`Fixed case ${id}.`)).toHaveLength(2)
      expect(f.changelogGate("v1.0.2", base, head)).toContain("changelog-gate: PASS")
    },
  )

  test("#given an indirect side pin followed by a real release-state revert #when the planner walks dev #then it still refuses the unrestored revert", () => {
    const f = createCorpusRepo("1.0.0")
    f.add(1)
    const previous = f.cut("1.0.1")
    f.land(previous)
    const landed = f.g("rev-parse", "HEAD")
    f.g("switch", "-qc", "source", previous)
    const pin = f.add(2)
    f.put("source.txt", "post-pin branch update\n")
    f.commit("update source branch")
    f.g("merge", "-q", "--no-ff", "-m", "update source with dev", "dev")
    f.g("switch", "-q", "dev")
    f.g("merge", "-q", "--no-ff", "-m", "merge source containing pin", "source")
    f.g("switch", "-q", "--detach", pin)
    f.cut("1.0.2")
    f.g("revert", "-m", "1", "--no-edit", landed)
    f.sync(f.start)
    const run = f.wake(["v1.0.0", "v1.0.1", "v1.0.2"])

    expect(() => run.step("generate")).toThrow(/unrestored release-state revert of v1\.0\.1/)
    expect(run.calls()).toBe("")
  })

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
