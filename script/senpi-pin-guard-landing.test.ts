import { describe, expect, test } from "bun:test"
import { releaseRepo } from "./fixtures/release-reconciler"
import { POSIX_WORKFLOW_ONLY } from "./fixtures/workflow-shell"

const tag = "v1.0.1"

function coveredCut() {
  const f = releaseRepo()
  f.add(1)
  const mirror = f.cut("1.0.1")
  f.add(2)
  f.land(f.cut("1.0.2"))
  // Naming the already installed pin must not turn a zero-file pin PR into a real pin bump.
  f.put("package.json", '{"version":"1.0.2","dependencies":{"@code-yeongyu/senpi":"2026.12.19-12"}}\n')
  f.put("bun.lock", '{"packages":{"@code-yeongyu/senpi":["@code-yeongyu/senpi@2026.12.19-12"]}}\n')
  f.commit("install the current pin")
  const base = f.sync(mirror)
  const wake = f.wake([tag, "v1.0.2"])
  wake.step("generate")
  wake.finish()
  const head = f.open(tag).head.sha
  return { ...f, mirror, base, head }
}

describe.skipIf(POSIX_WORKFLOW_ONLY)("PR pin guard on zero-file release landings (#17322)", () => {
  test("accepts the writer's missing-mirror repair, not an empty pin or a lookalike", () => {
    const f = coveredCut()
    expect(f.g("diff", "--name-only", f.base, f.head)).toBe("")
    expect(f.pinGuard(tag, f.head)).toContain("verified mirror ancestry")
    const changes: Record<string, string>[] = [
      { PIN_GUARD_TITLE: "pin Senpi 2026.12.19-12" },
      { PIN_GUARD_BODY: "ordinary PR" },
      { PIN_GUARD_BRANCH: "release/v1.0.2-source-state" },
      { PIN_GUARD_SAME_REPO: "false" },
    ]
    for (const change of changes) {
      expect(() => f.pinGuard(tag, f.head, change)).toThrow("empty PR")
    }
  })

  test("rejects forged parents and trees even with the writer's branch, title and body", () => {
    const f = coveredCut()
    const { g, base, mirror } = f
    for (const parents of [[base], [mirror, base], [base, f.start], [base, mirror, f.start]]) {
      const head = g("commit-tree", `${base}^{tree}`, ...parents.flatMap((p) => ["-p", p]), "-m", "lookalike")
      g("update-ref", `refs/remotes/origin/release/${tag}-source-state`, head)
      expect(() => f.pinGuard(tag, head)).toThrow("wrong landing parents")
    }
    const changed = g("commit-tree", `${mirror}^{tree}`, "-p", base, "-p", mirror, "-m", "different tree")
    g("update-ref", `refs/remotes/origin/release/${tag}-source-state`, changed)
    expect(() => f.pinGuard(tag, changed)).toThrow("empty PR")
    expect(() => f.pinGuard(tag, f.head)).toThrow("empty PR")
  })

  test("rejects the correct parents and tree if the mirror still has a release note to project", () => {
    const f = releaseRepo("1.0.2")
    f.add(1)
    const mirror = f.cut("1.0.1")
    const base = f.sync(mirror)
    const head = f.g("commit-tree", `${base}^{tree}`, "-p", base, "-p", mirror, "-m", "lost note")
    f.g("update-ref", `refs/remotes/origin/release/${tag}-source-state`, head)
    expect(() => f.pinGuard(tag, head)).toThrow("unexpected release-note change")
  })

  test("requires the current tag, mirror and base, and a real ancestry gap", () => {
    const f = coveredCut()
    const { g, head, mirror } = f
    g("update-ref", "refs/remotes/origin/master", f.start)
    expect(() => f.pinGuard(tag, head)).toThrow("empty PR")
    g("update-ref", "refs/remotes/origin/master", mirror)
    g("tag", "-f", tag, f.start)
    expect(() => f.pinGuard(tag, head)).toThrow("empty PR")
    g("tag", "-f", tag, mirror)
    const advanced = g("commit-tree", `${f.base}^{tree}`, "-p", f.base, "-m", "advance dev")
    g("update-ref", "refs/remotes/origin/dev", advanced)
    expect(() => f.pinGuard(tag, head)).toThrow("wrong landing parents")
    f.land(head)
    const current = f.sync(mirror)
    expect(() => f.pinGuard(tag, head)).toThrow("empty PR")
    const repeated = g("commit-tree", `${current}^{tree}`, "-p", current, "-p", mirror, "-m", "already covered")
    g("update-ref", `refs/remotes/origin/release/${tag}-source-state`, repeated)
    expect(() => f.pinGuard(tag, repeated)).toThrow("empty PR")
  })
})
