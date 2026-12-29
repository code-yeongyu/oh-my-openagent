import { describe, expect, test } from "bun:test"

import { candidateDigest, gateReport, type GateInput, renderReport } from "./gate"
import { goldenProblems } from "./golden-check"
import type { Baseline } from "./baseline"
import { HEAD, input, liveGolden, original } from "./gate-fixture"
import type { Outcome } from "./scenario-run"
import { SCENARIOS } from "./scenarios"
import { type DeclaredVersions, maskDeclaredVersions, readDeclaredVersions } from "./version-mask"

// Security contract of the changed-capability gate (design 7.4): the version mask is the one way a printed-version
// difference merges without its SDK call, so each refusal below has its own control. Built from the real case: the
// senpi pin bump of #15075 changes native-version's output from `(engine: senpi <base pin>)` to the new pin.

const ID = "native-version"
const scenarios = SCENARIOS.filter((scenario) => scenario.id === ID)
const declared = readDeclaredVersions(".")
if (declared === undefined) throw new Error("the repository has no native package manifest")
const base = liveGolden(ID, declared)
const NEW_PIN = "2099.1.2"
const bumped: DeclaredVersions = { ...declared, engine: NEW_PIN }
const withText = (outcome: Outcome, change: (stdout: string) => string): Outcome => ({
  ...outcome,
  stdout: change(`${outcome["stdout"]}`),
})
const pinBumped = withText(base, (stdout) => stdout.split(declared.engine).join(NEW_PIN))

type Versions = { readonly base: DeclaredVersions | undefined; readonly head: DeclaredVersions }
const BUMP: Versions = { base: declared, head: bumped }
// The mask is judged on a capability still compared base against head, so the control keeps install.version unresolved
// on both trees whatever the real record says (slice C1c clears that row).
const versionEntry = (JSON.parse(original) as Baseline).entries.filter((entry) => entry.id === "install.version")
const withVersionOpen = (entries: GateInput["head"]["unresolved"]) => [
  ...entries.filter((entry) => entry.id !== "install.version"),
  ...versionEntry,
]
const run = (after: Outcome, versions: Versions = BUMP, before: Outcome = base) =>
  gateReport(
    input({
      scenarios,
      base: { ...input().base, outcomes: { [ID]: before }, unresolved: withVersionOpen(input().base.unresolved ?? []) },
      head: { ...input().head, outcomes: { [ID]: after }, unresolved: withVersionOpen(input().head.unresolved) },
      versions,
    }),
  )

const failsAsChange = (after: Outcome, versions: Versions = BUMP, before: Outcome = base) => {
  const report = run(after, versions, before)
  expect(report.versionMasked).toEqual([])
  expect(report.failures).toEqual([expect.stringContaining(`scenario ${ID} answers differently`)])
}

describe("version mask (positive control: the engine pin bump of #15075)", () => {
  test("#given only the declared engine pin changed and native-version prints it #then it compares equal, is named and is digested", () => {
    expect(`${base["stdout"]}`).toContain(declared.engine)
    const report = run(pinBumped)
    expect(report.failures).toEqual([])
    expect(report.versionMasked).toEqual([`${ID}#version-mask`])
    expect(report.digest).toBe(candidateDigest(HEAD, [`${ID}#version-mask`]))
    expect(renderReport(report)).toContain(`VERSION MASK: ${ID}:`)
  })

  test("#given only the declared omo package version changed and native-version prints it #then it compares equal", () => {
    const after = withText(base, (stdout) => stdout.split(declared.omo).join("9.9.9"))
    expect(run(after, { base: declared, head: { ...declared, omo: "9.9.9" } }).failures).toEqual([])
  })
})

describe("version mask (the rest of the outcome is compared exactly)", () => {
  test("#given the pin bump plus a changed exit code #then it fails", () => {
    failsAsChange({ ...pinBumped, exit: Number(pinBumped["exit"]) + 1 })
  })

  test("#given the pin bump plus a changed stderr #then it fails", () => {
    failsAsChange({ ...pinBumped, stderr: `${pinBumped["stderr"]}warning\n` })
  })

  test("#given the pin bump plus an added outcome field #then it fails", () => {
    failsAsChange({ ...pinBumped, signal: "SIGTERM" })
  })

  test("#given the pin bump moved to the other stream #then it fails", () => {
    failsAsChange({ ...pinBumped, stdout: pinBumped["stderr"], stderr: pinBumped["stdout"] })
  })
})

describe("version mask (the reviewer's digest with another tier)", () => {
  test("#given a version-masked scenario and a candidate in one report #then the ids line lists the candidate first and the version mark last, and the digest covers both", () => {
    const report = gateReport(
      input({
        scenarios,
        base: { ...input().base, outcomes: { [ID]: base } },
        head: { ...input().head, outcomes: { [ID]: pinBumped } },
        versions: BUMP,
        changedFiles: ["packages/omo-native/bin/lib/thread.js"],
      }),
    )
    expect(report.failures).toEqual([])
    expect(report.candidates).toEqual(["threads.send"])
    expect(renderReport(report)).toContain(`count=2 ids=threads.send,${ID}#version-mask`)
    expect(report.digest).toBe(candidateDigest(HEAD, ["threads.send", `${ID}#version-mask`]))
  })
})

describe("version mask (negative controls)", () => {
  test("#given the pin bump plus one other changed character #then it fails", () => {
    failsAsChange(withText(pinBumped, (stdout) => stdout.replace("omo ", "omO ")))
  })

  test("#given the head prints a version its tree does not declare #then it is not masked and fails", () => {
    failsAsChange(pinBumped, { base: declared, head: declared })
  })

  test("#given the head prints the placeholder text itself #then it is never masked and fails", () => {
    failsAsChange(withText(base, (stdout) => stdout.split(declared.engine).join("<ENGINE_VERSION>")))
  })

  test("#given the merge base's output carries the placeholder text #then it is never masked and the bump fails", () => {
    const placeholderBase = withText(base, (stdout) => stdout.split(declared.engine).join("<ENGINE_VERSION>"))
    failsAsChange(pinBumped, BUMP, placeholderBase)
  })

  test("#given a merge base with no native manifest #then nothing is masked and the bump fails", () => {
    failsAsChange(pinBumped, { base: undefined, head: bumped })
  })

  // Release contract (#15464): a stamp only bumps versions, so goldens stored masked stay current across it.
  test("#given goldens stored masked #when only the declared versions bump #then the golden check stays current", () => {
    const golden = { [ID]: maskDeclaredVersions(base, declared) ?? {} }
    expect(goldenProblems(golden, { [ID]: base }, declared)).toEqual([])
    expect(goldenProblems(golden, { [ID]: pinBumped }, bumped)).toEqual([])
  })

  test("#given goldens stored masked #when the output changes beyond the version #then the golden check fails", () => {
    const golden = { [ID]: maskDeclaredVersions(base, declared) ?? {} }
    const changed = withText(base, (stdout) => `${stdout}extra`)
    expect(goldenProblems(golden, { [ID]: changed }, declared)).toEqual([
      expect.stringContaining(`goldens.json ${ID} differs from the scenario's live outcome`),
    ])
  })

  test("#given a live outcome that prints the placeholder itself #then the golden check refuses it", () => {
    const golden = { [ID]: maskDeclaredVersions(base, declared) ?? {} }
    const spoofed = withText(base, (stdout) => stdout.split(declared.engine).join("<ENGINE_VERSION>"))
    expect(goldenProblems(golden, { [ID]: spoofed }, declared)).toEqual([
      expect.stringContaining("prints a version placeholder itself"),
    ])
  })
})
