/// <reference types="bun-types" />

import { describe, expect, test } from "bun:test"
import { bundle, releaseRepo } from "./fixtures/release-reconciler"
import { POSIX_WORKFLOW_ONLY } from "./fixtures/workflow-shell"

describe.skipIf(POSIX_WORKFLOW_ONLY)("published release-state lease and refresh (#17304, #16744)", () => {
  test("#given a lease moves before verification or push #when woken again #then stale is flagged and only a fresh head is pushed and armed once", () => {
    const f = releaseRepo()
    f.add(1)
    const stamp = f.cut("1.1.0", "1.1.0-0.beta")
    f.sync(f.start)
    const tags = ["v1.1.0"]

    const first = f.wake(tags)
    first.step("generate")
    f.add(2)
    f.sync(f.start)
    first.step("verify")
    expect(first.flags()).toContain("stale=true")

    const second = f.wake(tags)
    second.step("generate")
    second.step("verify")
    f.add(3)
    const base = f.sync(f.start)
    second.step("write")
    expect(second.flags()).toContain("stale=true")
    expect(second.calls()).toBe("")
    expect(f.g("ls-remote", "origin", "refs/heads/release/*")).toBe("")

    const run = f.wake(tags)
    run.step("generate")
    const calls = run.finish()
    const pr = f.open(tags[0])
    expect(f.g("show", "-s", "--format=%P", pr.head.sha)).toBe(`${base} ${stamp}`)
    expect(calls.match(/pr create /g)).toHaveLength(1)
    expect(calls.match(/pr merge /g)).toHaveLength(1)
    expect(f.g("ls-remote", "--heads", "origin").split("\n")).toHaveLength(3)
  })

  test("#given an open armed landing #when dev receives a docs-only push #then the existing landing head is reused without churn", () => {
    const f = releaseRepo()
    f.add(1)
    f.cut("1.1.0", "1.1.0-0.beta")
    f.sync(f.start)
    const tags = ["v1.1.0"]

    const initial = f.wake(tags)
    initial.step("generate")
    initial.finish()
    const pr = f.open(tags[0])

    f.put("doc.md", "text")
    f.commit("doc")
    f.sync(f.start)
    const same = f.wake(tags, [pr])
    same.step("generate")
    expect(same.finish()).toBe("")
    expect(f.open(tags[0]).head.sha).toBe(pr.head.sha)
  })

  test("#given an open armed landing #when a bundle input changes on dev #then the existing PR head is refreshed and re-armed without opening a second PR", () => {
    const f = releaseRepo()
    f.add(1)
    const stamp = f.cut("1.1.0", "1.1.0-0.beta")
    f.sync(f.start)
    const tags = ["v1.1.0"]

    const initial = f.wake(tags)
    initial.step("generate")
    initial.finish()
    const pr = f.open(tags[0])

    f.put("input", "b")
    f.put(bundle, "bundle b 1.0.0\n")
    f.commit("bundle input changed")
    const next = f.sync(f.start)
    const refresh = f.wake(tags, [pr])
    refresh.step("generate")
    const renewed = refresh.finish()
    const head = f.open(tags[0]).head.sha
    expect(renewed).toContain("pr merge 42 --disable-auto")
    expect(renewed).not.toContain("pr create")
    expect(renewed).toContain(`pr merge 42 --merge --auto --match-head-commit ${head}`)
    expect(f.g("show", "-s", "--format=%P", head)).toBe(`${next} ${stamp}`)
    expect(f.g("show", `${head}:${bundle}`)).toBe("bundle b 1.1.0")
    expect(f.g("show", `${head}:assets/omo.schema.json`)).toBe("schema a 1.1.0")
    expect(f.g("show", `${head}:packages/omo-native/package.json`)).toContain("1.1.0-0.beta")
  })
})
