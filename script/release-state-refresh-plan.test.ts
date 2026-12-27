/// <reference types="bun-types" />

import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { fragment, log, releaseRepo } from "./fixtures/release-reconciler"
import { POSIX_WORKFLOW_ONLY } from "./fixtures/workflow-shell"

// Run the actual workflow entry points with a local bare origin, not a predicate about mergeability.
describe.skipIf(POSIX_WORKFLOW_ONLY)("published release-state reconciliation (#17304, #16744)", () => {
  test("#given a missing mirror PR and a covered beta #when two later cuts have landed #then close with proof and land only the missing ancestry", () => {
    const f = releaseRepo("5.1.161")
    const { g } = f
    const a = f.add(1)
    f.cut("5.1.162")
    f.sync(f.start)
    const first = f.wake(["v5.1.162"])
    first.step("generate")
    expect(first.finish()).toContain("pr create --base dev --head release/v5.1.162-source-state")
    const old = f.open("v5.1.162", 17299)
    f.add(2)
    const one = f.cut("5.1.163")
    f.add(3)
    const mirror = f.cut("5.1.164")
    f.land(one)
    const two = f.cut("5.1.165")
    f.land(two)
    f.add(4)
    const base = f.sync(mirror)
    expect(() => f.admit(base)).toThrow("does not contain origin/master")
    const tags = ["v5.1.165", "v5.1.164", "v5.1.163", "v5.1.162"]
    const run = f.wake(tags, [old])
    run.step("generate")
    const calls = run.finish()
    const head = f.open("v5.1.164").head.sha
    expect(calls).toContain("pr merge 17299 --disable-auto")
    expect(calls).toContain("pr close 17299 --comment Superseded")
    expect(calls).toContain(g("rev-parse", `${a}:${fragment(1)}`))
    expect(calls).toContain("in v5.1.163")
    expect(calls).toContain("pr create --base dev --head release/v5.1.164-source-state --title release: v5.1.164")
    expect(calls).toContain(`pr merge 42 --merge --auto --match-head-commit ${head}`)
    expect(g("show", "-s", "--format=%P", head)).toBe(`${base} ${mirror}`)
    expect(g("rev-parse", `${head}^{tree}`)).toBe(g("rev-parse", `${base}^{tree}`))
    expect(g("rev-parse", "origin/dev")).toBe(base)
    f.land(head)
    const checks = f.gates("v5.1.164", base, head)
    expect(checks.changelog).toContain("3 proven fragments, unchanged base tree")
    expect(checks.schemas).toContain("does not change assets/*.schema.json")
    expect(g("diff", "--name-only", base, "HEAD")).toBe("")
    f.admit(f.sync(mirror))
    const replay = f.wake(tags.reverse())
    expect(replay.step("generate")).toContain("No outstanding release state")
    expect(replay.flags()).toBe("")
    expect(replay.calls()).toBe("")
  })

  test("#given two intervening releases and an older stamp with one note left #then add only that note without downgrading anything", () => {
    const f = releaseRepo()
    f.add(1)
    const one = f.cut("1.0.1")
    f.add(2)
    const two = f.cut("1.0.2")
    f.add(3)
    const mirror = f.cut("1.0.2-beta.1")
    f.land(one)
    f.sync(f.start)
    const second = f.wake(["v1.0.1", "v1.0.2"])
    second.step("generate")
    second.finish()
    f.land(f.open("v1.0.2").head.sha)
    expect(f.g("merge-base", "--is-ancestor", two, "HEAD")).toBe("")
    f.add(4)
    const base = f.sync(mirror)
    const run = f.wake(["v1.0.2-beta.1", "v1.0.2", "v1.0.1"])
    run.step("generate")
    run.finish()
    const head = f.open("v1.0.2-beta.1").head.sha
    f.land(head)
    expect(f.g("diff", "--name-only", base, "HEAD").split("\n")).toEqual(["CHANGELOG.md", fragment(3), log])
    for (const id of [1, 2, 3]) {
      expect(f.read("CHANGELOG.md").split(`Fixed case ${id}.`)).toHaveLength(2)
      expect(f.read(log).split(`Case ${id}`)).toHaveLength(2)
    }
    expect(f.g("ls-files", "changes/unreleased")).toBe(fragment(4))
    expect(f.gates("v1.0.2-beta.1", base, head).changelog).toContain("changelog-gate: PASS")
  })

  test("#given a branch with a different stamp #then refuse even when it has the right PR marker", () => {
    const f = releaseRepo()
    f.add(1)
    f.cut("1.1.0")
    const other = f.cut("1.2.0")
    f.sync(f.start)
    f.g("push", "-q", "origin", `${other}:refs/heads/release/v1.1.0-source-state`)
    const run = f.wake(["v1.1.0"], [f.open("v1.1.0")])
    expect(() => run.step("generate")).toThrow("wrong landing parents")
    expect(run.calls()).toBe("")
  })

  test("#given another armed landing #then a new mirror takes priority regardless of inventory order", () => {
    const f = releaseRepo()
    f.add(1)
    const mirror = f.cut("1.1.0")
    f.add(2)
    f.cut("1.2.0")
    f.sync(f.start)
    const first = f.wake(["v1.2.0"])
    first.step("generate")
    first.finish()
    const old = f.open("v1.2.0", 14)
    f.sync(mirror)
    const next = f.wake(["v1.2.0", "v1.1.0"], [old])
    next.step("generate")
    const calls = next.finish()
    expect(calls).toMatch(/^pr merge 14 --disable-auto[\s\S]+pr create --base dev --head release\/v1.1.0-source-state/)
    expect(calls.match(/--auto /g)).toHaveLength(1)
  })

  test.each(["edit", "delete", "prose", "tag", "unpublished"])(
    "#given invalid proof: %s #then no landing or closure",
    (kind) => {
      const f = releaseRepo()
      f.add(1)
      const first = f.cut("1.0.1")
      f.add(2)
      const mirror = f.cut("1.1.0")
      if (kind === "tag" || kind === "unpublished") {
        f.land(first)
        if (kind === "tag") f.g("tag", "-d", "v1.0.1")
      } else {
        if (kind === "edit") f.put(fragment(2), "changed\n")
        if (kind === "delete") f.g("rm", fragment(2))
        if (kind === "prose") f.put(log, "hand edited\n")
        f.commit(kind)
      }
      f.sync(mirror)
      const run = f.wake(["v1.1.0"])
      expect(() => run.step("generate")).toThrow(
        kind === "tag"
          ? /refs\/tags\/v1.0.1/
          : kind === "unpublished"
            ? /unpublished intervening cut/
            : /unexpected release-note change/,
      )
      expect(run.flags()).toBe("")
      expect(run.calls()).toBe("")
    },
  )

  test.each(["parents", "mirror"])(
    "#given a fully covered cut with wrong %s #then the gate refuses an empty landing",
    (kind) => {
      const f = releaseRepo()
      f.add(1)
      const stamp = f.cut("1.0.1")
      const later = f.cut("1.0.2")
      f.land(later)
      const base = f.sync(kind === "mirror" ? later : stamp)
      const parents = kind === "parents" ? [stamp, base] : [base, stamp]
      const head = f.g("commit-tree", `${base}^{tree}`, "-p", parents[0], "-p", parents[1], "-m", "wrong provenance")
      f.land(head)
      expect(() => f.gates("v1.0.1", base, head)).toThrow("not an ancestry-only mirror landing")
    },
  )

  test("#given a branch created after verification #then the writer requests a fresh plan without clobbering it", () => {
    const f = releaseRepo()
    const pin = f.add(1)
    const mirror = f.cut("1.0.1")
    f.sync(mirror)
    const run = f.wake(["v1.0.1"])
    run.step("generate")
    run.step("verify")
    f.g("push", "-q", "origin", `${pin}:refs/heads/release/v1.0.1-source-state`)
    run.step("write")
    expect(run.flags()).toContain("stale=true")
    expect(run.calls()).toBe("")
    expect(f.open("v1.0.1").head.sha).toBe(pin)
  })

  test("#given a bundle with the right parents but an extra file #then writer preflight rejects it before a push", () => {
    const f = releaseRepo()
    f.add(1)
    const stamp = f.cut("1.0.1")
    const base = f.sync(stamp)
    const run = f.wake(["v1.0.1"])
    run.step("generate")
    const bundlePath = join(run.output, "landing.bundle")
    f.g("fetch", bundlePath, "refs/heads/generated-landing")
    f.g("read-tree", "FETCH_HEAD")
    f.put("unrelated", "not release state")
    f.g("add", "unrelated")
    const head = f.g("commit-tree", f.g("write-tree"), "-p", base, "-p", stamp, "-m", "stray file")
    f.g("branch", "generated-landing", head)
    f.g("bundle", "create", bundlePath, "refs/heads/generated-landing", `^${base}`, `^${stamp}`)
    expect(() => run.step("verify")).toThrow("non-release file: unrelated")
    expect(f.g("ls-remote", "origin", "refs/heads/release/*")).toBe("")
    expect(run.calls()).toBe("")
  })

  test("#given an intervening cut that overlaps a pre-pin landing #then prove the entire chain before adding the last note", () => {
    const f = releaseRepo()
    f.add(1)
    const first = f.cut("1.0.1")
    f.add(2)
    f.cut("1.0.2")
    f.land(first)
    f.add(3)
    const mirror = f.cut("1.0.3")
    f.sync(f.start)
    const earlier = f.wake(["v1.0.1", "v1.0.2"])
    earlier.step("generate")
    earlier.finish()
    f.land(f.open("v1.0.2").head.sha)
    f.sync(mirror)
    const run = f.wake(["v1.0.1", "v1.0.2", "v1.0.3"])
    run.step("generate")
    run.finish()
    f.land(f.open("v1.0.3").head.sha)
    expect(f.g("ls-files", "changes/unreleased")).toBe("")
    for (const id of [1, 2, 3]) expect(f.read(log).split(`Case ${id}`)).toHaveLength(2)
  })

  test("#given an admitted emergency cherry-pick #when its original merge is on dev #then project that fragment without picking code again", () => {
    const f = releaseRepo()
    f.add(1)
    const pick = f.add(2)
    f.g("switch", "-qc", "emergency", f.start)
    f.g("cherry-pick", "-x", pick)
    const stamp = f.cut("1.1.0")
    f.g("push", "-q", "origin", `${stamp}:refs/heads/hotfix/v1.1.0`)
    const base = f.sync(stamp)
    const run = f.wake(["v1.1.0"])
    run.step("generate")
    expect(JSON.parse(readFileSync(join(run.output, "plan.json"), "utf8")).selected.stamp).toBe(stamp)
    run.finish()
    const head = f.open("v1.1.0").head.sha
    expect(f.g("show", "-s", "--format=%P", head)).toBe(`${base} ${stamp}`)
    expect(f.g("ls-tree", "-r", "--name-only", head, "--", "changes/unreleased")).toBe(fragment(1))
    f.land(head)
    expect(f.changelogGate("v1.1.0", base, head)).toContain("changelog-gate: PASS")
  })
})
