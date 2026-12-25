// given / when / then
import { describe, expect, test } from "bun:test"
import { runCli } from "../src/cli/main.ts"
import { runDoctor } from "../src/features/lifecycle.ts"

describe("setup + doctor round-trips (sandbox, injected deps)", () => {
  test("#given healthy sandbox deps #when doctor --json #then exit 0 and parseable JSON with check ids", () => {
    // given
    const deps = {
      doctorDeps: { configValid: true, skillsStaged: true, engineAvailable: true, credentialStoreAvailable: true, censusNames: ["keyword-modes", "memory"] },
    }
    // when
    const r = runCli(["doctor", "--json"], deps)
    // then
    expect(r.code).toBe(0)
    const parsed = JSON.parse(r.lines.join("\n")) as { ok: boolean; checks: Array<{ id: string }> }
    expect(parsed.ok).toBe(true)
    expect(parsed.checks.map((c) => c.id)).toContain("exclusions-absent")
    expect(parsed.checks.map((c) => c.id)).toContain("config-valid")
  })

  test("#given excluded surface in census #when doctor #then exit 1 (RED control for exclusions-absent)", () => {
    const r = runCli(["doctor"], {
      doctorDeps: { configValid: true, skillsStaged: true, engineAvailable: true, credentialStoreAvailable: true, censusNames: ["omo_browser_bridge"] },
    })
    expect(r.code).toBe(1)
    expect(r.lines.join("\n")).toContain("exclusions-absent")
  })

  test("#given all sources present #when setup --dry-run #then stages in order, OAuth never imported note present", () => {
    const r = runCli(["setup", "--dry-run"], { isTTY: false })
    expect(r.code).toBe(0)
    const out = r.lines.join("\n")
    expect(out).toContain("detect")
    expect(out.indexOf("detect")).toBeLessThan(out.indexOf("model-choices"))
    expect(out.toLowerCase()).toContain("oauth")
  })

  test("#given no TTY #when setup without --dry-run #then refused, code 1", () => {
    const r = runCli(["setup"], { isTTY: false })
    expect(r.code).toBe(1)
  })

  test("#given doctor deps where skills missing #when runDoctor #then ok=false fail named", () => {
    const res = runDoctor({ configValid: true, skillsStaged: false, engineAvailable: true, credentialStoreAvailable: true, censusNames: [] })
    expect(res.ok).toBe(false)
    expect(res.checks.find((c) => c.id === "skills-staged")?.status).toBe("fail")
  })
})
