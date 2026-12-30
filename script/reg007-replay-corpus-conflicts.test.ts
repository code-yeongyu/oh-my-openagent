/// <reference types="bun-types" />

import { describe, expect, test } from "bun:test"
import { createCorpusRepo } from "./fixtures/reg007-corpus-helpers"
import { bundle, fragment, log } from "./fixtures/release-reconciler"
import { POSIX_WORKFLOW_ONLY } from "./fixtures/workflow-shell"

describe.skipIf(POSIX_WORKFLOW_ONLY)("REG-007 real git-repo replay corpus: occurrences 1-8 (#17615)", () => {
  test("#occ1 (#17051, v5.1.141) intervening release rewrote CHANGELOG.md -> projects cleanly onto moved dev without prose merge conflict", async () => {
    const f = createCorpusRepo("5.1.140")
    f.add(101)
    const s141 = f.cut("5.1.141")
    f.add(102)
    const s142 = f.cut("5.1.142")
    f.land(s142)
    const base = f.sync(s141)

    const wake = f.wake(["v5.1.141", "v5.1.142"])
    wake.step("generate")
    wake.step("verify")
    await f.runWriteFast(wake)

    const head = f.open("v5.1.141").head.sha
    expect(f.g("show", "-s", "--format=%P", head)).toBe(`${base} ${s141}`)
    f.land(head)
    expect(f.changelogGate("v5.1.141", base, head)).toContain("changelog-gate: PASS")
  })

  test("#occ2 (#17100, v5.1.146) intervening release headings supersede older cut -> retires PR with byte-exact fragment proof", async () => {
    const f = createCorpusRepo("5.1.145")
    f.add(201)
    f.cut("5.1.146")
    f.sync(f.start)
    const w1 = f.wake(["v5.1.146"])
    w1.step("generate")
    w1.step("verify")
    await f.runWriteFast(w1)
    const pr146 = f.open("v5.1.146", 17100)

    f.add(202)
    const s147 = f.cut("5.1.147")
    f.land(s147)
    f.sync(s147)

    const w2 = f.wake(["v5.1.146", "v5.1.147"], [pr146])
    w2.step("generate")
    w2.step("verify")
    await f.runWriteFast(w2)

    expect(w2.calls()).toContain("pr close 17100 --comment Superseded")
  })

  test("#occ3 (#17112, v5.1.150) older pin behind intervening v5.1.149 -> projects only remaining note without downgrading", async () => {
    const f = createCorpusRepo("5.1.148")
    f.add(301)
    const s149 = f.cut("5.1.149")
    f.add(302)
    const s150 = f.cut("5.1.150")
    f.land(s149)
    const base = f.sync(s149)

    const wake = f.wake(["v5.1.149", "v5.1.150"])
    wake.step("generate")
    wake.step("verify")
    await f.runWriteFast(wake)

    const head = f.open("v5.1.150").head.sha
    f.land(head)
    expect(f.read("CHANGELOG.md")).toContain("## [5.1.150]")
    expect(f.read("CHANGELOG.md")).toContain("## [5.1.149]")
    expect(f.read("CHANGELOG.md").split("Fixed case 301.")).toHaveLength(2)
    expect(f.read("CHANGELOG.md").split("Fixed case 302.")).toHaveLength(2)
    expect(f.changelogGate("v5.1.150", base, head)).toContain("changelog-gate: PASS")
  })

  test("#occ4 (#17140, v5.1.153) Risk 1: pre-pin target.source fragment auto-reverted on dev before beta lands -> projects remaining notes without wedging", async () => {
    const f = createCorpusRepo("5.1.151")
    const mergedPr = f.addMergedPr(401)
    f.add(402)
    const s153 = f.cut("5.1.153")
    f.autoRevertMerge(mergedPr, 17138)
    const base = f.sync(f.start)

    const wake = f.wake(["v5.1.153"])
    wake.step("generate")
    wake.step("verify")
    await f.runWriteFast(wake)

    const head = f.open("v5.1.153").head.sha
    f.land(head)
    expect(f.g("show", "-s", "--format=%P", head)).toBe(`${base} ${s153}`)
    expect(f.read("CHANGELOG.md")).toContain("## [5.1.153]")
    expect(f.read("CHANGELOG.md")).toContain("Fixed case 402.")
    expect(f.read("CHANGELOG.md")).not.toContain("Fixed case 401.")
    expect(f.g("ls-files", "changes/unreleased")).toBe("")
  })

  test("#occ5 (#17144, v5.1.154) Risk 6: unrelated docs-only dev push between generate and verify -> reuses verified landing without livelock", async () => {
    const f = createCorpusRepo("5.1.151")
    f.add(501)
    const s154 = f.cut("5.1.154")
    f.put("input", "v2")
    f.put(bundle, "bundle v2 5.1.151\n")
    f.commit("bundle input moved")
    f.sync(f.start)

    const wake = f.wake(["v5.1.154"])
    wake.step("generate")

    f.put("docs/guide/reconciler.md", "docs update during generate\n")
    f.commit("docs: update guide during generate window")
    const movedBase = f.sync(f.start)

    wake.step("verify")
    expect(wake.flags()).not.toContain("stale=true")
    await f.runWriteFast(wake)

    const head = f.open("v5.1.154").head.sha
    expect(f.g("show", "-s", "--format=%P", head)).toBe(`${movedBase} ${s154}`)
    expect(f.g("show", `${head}:docs/guide/reconciler.md`)).toBe("docs update during generate")
  })

  test("#occ6 (#17269, v5.1.159) Risk 4: concurrent already-disarmed/closed PR and silent disarm on head===landing -> idempotent write re-arms without throwing", async () => {
    const f = createCorpusRepo("5.1.158")
    f.add(601)
    f.cut("5.1.159")
    f.sync(f.start)

    const init = f.wake(["v5.1.159"])
    init.step("generate")
    init.step("verify")
    await f.runWriteFast(init)
    const pr159 = f.open("v5.1.159", 17269)

    f.put("doc.md", "minor note\n")
    f.commit("docs: minor note")
    f.sync(f.start)

    const wake = f.wake(["v5.1.159"], [pr159])
    wake.step("generate")
    wake.step("verify")
    f.setFaults({ silentDisarmNumber: 17269 })
    await f.runWriteFast(wake)

    expect(wake.calls()).toContain(`pr merge 17269 --merge --auto --match-head-commit ${pr159.head.sha}`)
    expect(wake.flags()).not.toContain("stale=true")
  })

  test("#occ7 (#17299, v5.1.162) superseded cut whose PR was already disarmed/closed concurrently -> idempotent closure succeeds cleanly", async () => {
    const f = createCorpusRepo("5.1.161")
    f.add(701)
    f.cut("5.1.162")
    f.sync(f.start)
    const init = f.wake(["v5.1.162"])
    init.step("generate")
    init.step("verify")
    await f.runWriteFast(init)
    const pr162 = f.open("v5.1.162", 17299)

    f.add(702)
    const s163 = f.cut("5.1.163")
    f.land(s163)
    f.sync(s163)

    const wake = f.wake(["v5.1.162", "v5.1.163"], [pr162])
    wake.step("generate")
    wake.step("verify")
    f.setFaults({
      disableAutoError: "GraphQL: Pull request Auto merge is not enabled (disablePullRequestAutoMerge)",
      closeError: "GraphQL: Pull request is already closed",
    })
    await f.runWriteFast(wake)

    expect(wake.flags()).not.toContain("stale=true")
  })

  test("#occ8 (#17304, v5.1.164) Risk 7: owed master mirror prioritized over a non-historical broken beta PR -> master mirror lands without starvation", async () => {
    const f = createCorpusRepo("5.1.161")
    f.add(801)
    const s163 = f.cut("5.1.163")
    f.add(802)
    const mirror = f.cut("5.1.164")
    f.land(s163)
    const s165 = f.cut("5.1.165")
    f.land(s165)
    f.add(803)
    const brokenBeta = f.cut("5.1.166-beta.1")
    f.g("push", "-q", "origin", `${s163}:refs/heads/release/v5.1.166-beta.1-source-state`)
    const brokenPr = f.open("v5.1.166-beta.1", 17300)
    const base = f.sync(mirror)

    expect(brokenBeta).not.toBe(s163)
    const wake = f.wake(["v5.1.163", "v5.1.164", "v5.1.165", "v5.1.166-beta.1"], [brokenPr])
    const genOut = wake.step("generate")
    expect(genOut).toContain("::warning::Isolating broken beta v5.1.166-beta.1")
    wake.step("verify")
    await f.runWriteFast(wake)

    const head = f.open("v5.1.164").head.sha
    expect(f.g("show", "-s", "--format=%P", head)).toBe(`${base} ${mirror}`)
    expect(f.g("rev-parse", `${head}^{tree}`)).toBe(f.g("rev-parse", `${base}^{tree}`))
    expect(wake.calls()).toContain("pr merge 17300 --disable-auto")
    expect(wake.calls()).toContain(`pr create --base dev --head release/v5.1.164-source-state`)
    f.land(head)
    expect(f.read(log)).toContain("Case 802")
    const landedBase = f.sync(mirror)
    expect(f.g("merge-base", "--is-ancestor", mirror, landedBase)).toBe("")
    const stableAdmit = f.admitWithEnv(landedBase, {
      RELEASE_CHANNEL: "stable",
      PUBLISHED_RELEASE_TAGS: "v5.1.163\nv5.1.164\nv5.1.165",
    })
    expect(stableAdmit.status, `${stableAdmit.stdout}${stableAdmit.stderr}`).toBe(0)
  })
})
