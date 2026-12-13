import { describe, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  checkPlanTraceability,
  classifyProfile,
  parseProfileFlag,
  resolveProfile,
  run,
} from "./engineering-profile.mjs"
import scenarios from "./eval-scenarios.json"

describe("parseProfileFlag", () => {
  test("#given a leading profile flag #when parsed #then the flag is separated from the intent", () => {
    expect(parseProfileFlag("--strict add a bet type")).toEqual({ requested: "strict", intent: "add a bet type" })
  })

  test("#given a flag after the request text #when parsed #then it still counts and the intent keeps its words", () => {
    expect(parseProfileFlag("add  a bet type --critical")).toEqual({ requested: "critical", intent: "add a bet type" })
  })

  test("#given no flag #when parsed #then the request is auto", () => {
    expect(parseProfileFlag("fix the trailing dot bug")).toEqual({ requested: null, intent: "fix the trailing dot bug" })
    expect(parseProfileFlag("")).toEqual({ requested: null, intent: "" })
  })

  test("#given two different flags #when parsed #then it refuses instead of picking one", () => {
    expect(() => parseProfileFlag("--light --critical do it")).toThrow(/conflicting profile flags/)
  })

  test("#given a flag-looking word inside the request #when parsed #then only standalone flags count", () => {
    expect(parseProfileFlag("make --strict-mode configurable")).toEqual({
      requested: null,
      intent: "make --strict-mode configurable",
    })
  })
})

describe("classifyProfile", () => {
  const cases: ReadonlyArray<[Parameters<typeof classifyProfile>[0], string]> = [
    [{ workType: "bug", complexity: "small", risk: "low", certainty: "clear" }, "light"],
    [{ workType: "bug", complexity: "small", risk: "low", certainty: "partial" }, "standard"],
    [{ workType: "feature", complexity: "medium", risk: "medium", certainty: "clear" }, "standard"],
    [{ workType: "feature", complexity: "large", risk: "medium", certainty: "clear" }, "strict"],
    [{ workType: "feature", complexity: "small", risk: "high", certainty: "clear" }, "strict"],
    [{ workType: "infra", complexity: "small", risk: "low", certainty: "clear" }, "strict"],
    [{ workType: "migration", complexity: "medium", risk: "high", certainty: "clear" }, "critical"],
    [{ workType: "security", complexity: "small", risk: "high", certainty: "clear" }, "critical"],
    [{ workType: "architecture", complexity: "strategic", risk: "high", certainty: "partial" }, "critical"],
    [{ workType: "feature", complexity: "trivial", risk: "critical", certainty: "clear" }, "critical"],
  ]
  for (const [classification, profile] of cases) {
    test(`#given ${JSON.stringify(classification)} #when classified #then the auto profile is ${profile}`, () => {
      expect(classifyProfile(classification)).toBe(profile)
    })
  }

  test("#given a value outside the vocabulary #when classified #then it throws naming the field", () => {
    expect(() => classifyProfile({ workType: "feature", complexity: "huge", risk: "low", certainty: "clear" })).toThrow(
      /invalid complexity "huge"/,
    )
  })
})

describe("resolveProfile", () => {
  test("#given no classification yet #when resolved #then a typed flag is binding and no flag is pending auto", () => {
    expect(resolveProfile({ requested: "strict" })).toMatchObject({ profile: "strict", source: "flag" })
    expect(resolveProfile({})).toMatchObject({ profile: "auto", source: "pending" })
  })

  test("#given an auto profile and no flag #when resolved #then auto is the profile", () => {
    expect(resolveProfile({ auto: "standard" })).toMatchObject({ profile: "standard", source: "auto" })
  })

  test("#given a flag stricter than auto #when resolved #then the flag wins", () => {
    expect(resolveProfile({ requested: "critical", auto: "light" })).toMatchObject({ profile: "critical", source: "flag" })
  })

  test("#given a flag weaker than a non-critical auto #when resolved #then the flag wins", () => {
    expect(resolveProfile({ requested: "light", auto: "strict" })).toMatchObject({ profile: "light", source: "flag" })
  })

  test("#given a flag weaker than an auto critical #when resolved without confirmation #then critical stays and confirmation is demanded", () => {
    expect(resolveProfile({ requested: "light", auto: "critical" })).toEqual({
      profile: "critical",
      source: "auto",
      requested: "light",
      auto: "critical",
      downgrade_requires_confirmation: true,
    })
  })

  test("#given a confirmed downgrade from critical #when resolved #then the requested profile applies with its source recorded", () => {
    expect(resolveProfile({ requested: "standard", auto: "critical", confirmDowngrade: true })).toMatchObject({
      profile: "standard",
      source: "confirmed-downgrade",
    })
  })
})

describe("eval scenarios fixture", () => {
  for (const scenario of scenarios.scenarios) {
    test(`#given scenario ${scenario.id} (${scenario.title}) #when its classification is resolved #then the expected profile is binding`, () => {
      const auto = classifyProfile(scenario.classification)
      expect(auto).toBe(scenario.expected.profile)
      expect(resolveProfile({ requested: parseProfileFlag(scenario.prompt).requested, auto }).profile).toBe(
        scenario.expected.profile,
      )
    })
  }

  test("#given the fixture #when inspected #then every scenario has a prompt that invokes the command and both property lists", () => {
    expect(scenarios.scenarios.map((scenario) => scenario.id)).toEqual(["A", "B", "C", "D", "E"])
    for (const scenario of scenarios.scenarios) {
      expect(scenario.prompt.startsWith("/ulw-plan-engineering ")).toBe(true)
      expect(scenario.expected.properties.must.length).toBeGreaterThan(0)
      expect(scenario.expected.properties.must_not.length).toBeGreaterThan(0)
    }
  })
})

// The real ulw-plan scaffold writes the skeleton the validator must accept: an engineering plan is
// that skeleton with todos appended, never a different format.
const SCAFFOLD = join(import.meta.dir, "..", "..", "ulw-plan", "scripts", "scaffold-plan.mjs")

function buildPlanSkeleton(slug: string, intent: "clear" | "unclear"): string {
  const cwd = mkdtempSync(join(tmpdir(), "ulw-plan-engineering-scaffold-"))
  try {
    execFileSync(process.execPath, [SCAFFOLD, slug, `--${intent}`], { cwd, stdio: "pipe" })
    return readFileSync(join(cwd, ".omo", "plans", `${slug}.md`), "utf8")
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
}

const CONTRACT = `
### Engineering contract
Spec: embedded
- REQ-001: a bet is settled at most once
- REQ-002: the ledger total is conserved by a repeated settlement
- AC-001 (REQ-001): Given a settled bet when settle is called again then AlreadySettled is returned
- AC-002 (REQ-002): Given a settled bet when settle is called again then the ledger total is unchanged
`

function todo(number: number, lines: readonly string[]): string {
  return [`- [ ] ${number}. Slice ${number}`, ...lines.map((line) => `  ${line}`)].join("\n")
}

const ENGINEERING_LINES = [
  "Slice: SLICE-001 | Risk: high",
  "Testing strategy: tdd (unit, settlement API)",
  "Requirements: REQ-001, REQ-002",
  "Acceptance: AC-001, AC-002",
  "ADRs: none",
  "Engineering contract:",
  "  TDD: RED test fails for AlreadySettled missing -> GREEN -> REFACTOR",
  "Worker skills (load_skills): programming",
  "Recommended task executor category: unspecified-high",
]

const TRACEABILITY = `
### Traceability
| REQ | AC | Slice todo | Evidence |
| --- | --- | --- | --- |
| REQ-001 | AC-001 | 1 | task-1 |
| REQ-002 | AC-002 | 1 | task-1 |
`

function engineeringPlan({
  contract = CONTRACT,
  todos = [todo(1, ENGINEERING_LINES)],
  traceability = TRACEABILITY,
}: { contract?: string; todos?: readonly string[]; traceability?: string } = {}): string {
  const skeleton = buildPlanSkeleton("settle-once", "clear")
  return skeleton
    .replace("### Must have", `${contract}\n### Must have`)
    .replace(/- \[ \] 1\. <title>[\s\S]*?(?=\n## Final verification wave)/, todos.join("\n"))
    .replace(/(## Success criteria[\s\S]*)$/, `$1${traceability}`)
}

describe("checkPlanTraceability", () => {
  test("#given a plan whose slices cover every defined REQ and AC #when checked #then it passes", () => {
    const result = checkPlanTraceability(engineeringPlan())
    expect(result).toMatchObject({ ok: true, errors: [], summary: { todos: 1, slices: 1, requirements: 2, acceptance_criteria: 2 } })
  })

  test("#given the plain ulw-plan skeleton #when checked #then it is reported as not an engineering plan instead of passing", () => {
    const result = checkPlanTraceability(buildPlanSkeleton("plain", "clear"))
    expect(result.ok).toBe(false)
    expect(result.errors.some((error) => error.includes("not an engineering plan"))).toBe(true)
  })

  test("#given a todo naming an undefined AC #when checked #then the dangling id is reported", () => {
    const lines = ENGINEERING_LINES.map((line) => (line.startsWith("Acceptance:") ? "Acceptance: AC-001, AC-009" : line))
    const result = checkPlanTraceability(engineeringPlan({ todos: [todo(1, lines)] }))
    expect(result.errors).toContain("todo 1: AC-009 is not defined in the engineering contract or spec")
    expect(result.errors).toContain("AC-002 is defined but no todo delivers it")
  })

  test("#given two todos claiming the same slice id #when checked #then the duplicate is reported", () => {
    const result = checkPlanTraceability(engineeringPlan({ todos: [todo(1, ENGINEERING_LINES), todo(2, ENGINEERING_LINES)] }))
    expect(result.errors).toContain("todo 2: SLICE-001 is already used by another todo")
  })

  test("#given a traceability table missing a REQ row #when checked #then the missing row is reported", () => {
    const result = checkPlanTraceability(
      engineeringPlan({ traceability: TRACEABILITY.split("\n").filter((line) => !line.includes("REQ-002")).join("\n") }),
    )
    expect(result.errors).toEqual([
      "REQ-002 has no row in the `### Traceability` table",
      "AC-002 has no row in the `### Traceability` table",
    ])
  })

  test("#given ids defined only in a standalone spec #when checked with the spec #then the spec supplies the definitions", () => {
    const planWithoutIds = engineeringPlan({ contract: "### Engineering contract\nSpec: .omo/specs/settle-once.md" })
    expect(checkPlanTraceability(planWithoutIds).ok).toBe(false)
    expect(checkPlanTraceability(planWithoutIds, CONTRACT).ok).toBe(true)
  })

  test("#given a traceability table missing an AC row #when checked #then the missing AC row is reported like a REQ row", () => {
    const result = checkPlanTraceability(
      engineeringPlan({ traceability: TRACEABILITY.replace("| REQ-002 | AC-002 | 1 | task-1 |", "| REQ-002 | - | 1 | task-1 |") }),
    )
    expect(result.errors).toEqual(["AC-002 has no row in the `### Traceability` table"])
  })

  test("#given a todo naming an ADR #when checked with a spec that defines it #then it passes, and an undefined ADR is reported", () => {
    const withAdr = ENGINEERING_LINES.map((line) => (line.startsWith("ADRs:") ? "ADRs: ADR-001" : line))
    const spec = `${CONTRACT}\n## Decisions\n- ADR-001: settle through the ledger, never the bet row\n`
    expect(checkPlanTraceability(engineeringPlan({ todos: [todo(1, withAdr)] }), spec).ok).toBe(true)

    const dangling = ENGINEERING_LINES.map((line) => (line.startsWith("ADRs:") ? "ADRs: ADR-001, ADR-007" : line))
    const result = checkPlanTraceability(engineeringPlan({ todos: [todo(1, dangling)] }), spec)
    expect(result.errors).toEqual(["todo 1: ADR-007 is not defined in the spec"])
  })

  test("#given a todo naming an ADR #when checked without a spec #then the ADR is not resolved and nothing is reported for it", () => {
    const withAdr = ENGINEERING_LINES.map((line) => (line.startsWith("ADRs:") ? "ADRs: ADR-007" : line))
    expect(checkPlanTraceability(engineeringPlan({ todos: [todo(1, withAdr)] })).ok).toBe(true)
  })

  test("#given Slice and Requirements lines only inside the Engineering contract block #when checked #then they do not count as the todo's own fields", () => {
    const buried = [
      "Acceptance: AC-001, AC-002",
      "ADRs: none",
      "Engineering contract:",
      "  Slice: SLICE-001 | Risk: high | Testing strategy: unit",
      "  Requirements: REQ-001, REQ-002",
      "  TDD: RED test fails for AlreadySettled missing -> GREEN -> REFACTOR",
      "Worker skills (load_skills): programming",
      "Recommended task executor category: unspecified-high",
    ]
    const result = checkPlanTraceability(engineeringPlan({ todos: [todo(1, buried)] }))
    expect(result.ok).toBe(false)
    expect(result.errors).toContain("todo 1: missing `Slice:` line")
    expect(result.errors).toContain("todo 1: missing `Requirements:` line")
  })
})

describe("checkPlanTraceability - the Traceability table is parsed, not searched", () => {
  test("#given REQ and AC ids only in prose under the Traceability heading and elsewhere in Success criteria #when checked #then nothing counts as traced", () => {
    const prose = "\n### Traceability\nTODO: REQ-001 and AC-001 mappings will go here, then REQ-002 and AC-002.\n"
    const result = checkPlanTraceability(engineeringPlan({ traceability: prose }))
    expect(result.ok).toBe(false)
    expect(result.errors).toEqual([
      "`### Traceability` has no table",
      "REQ-001 has no row in the `### Traceability` table",
      "REQ-002 has no row in the `### Traceability` table",
      "AC-001 has no row in the `### Traceability` table",
      "AC-002 has no row in the `### Traceability` table",
    ])
  })

  test("#given a well-formed table whose rows name existing todos #when checked #then it passes", () => {
    const table = "\n### Traceability\n| REQ | AC | Slice todo | Evidence |\n| :--- | --- | ---: | --- |\n| REQ-001 | AC-001 | 1 | task-1 |\n| REQ-002 | AC-002 | #1 | task-1 |\n"
    expect(checkPlanTraceability(engineeringPlan({ traceability: table }))).toMatchObject({ ok: true, errors: [] })
  })

  test("#given a row naming a todo the plan does not have, and a row naming none #when checked #then each row is reported", () => {
    const table = TRACEABILITY.replace("| REQ-001 | AC-001 | 1 | task-1 |", "| REQ-001 | AC-001 | 7 | task-7 |").replace(
      "| REQ-002 | AC-002 | 1 | task-1 |",
      "| REQ-002 | AC-002 | - | task-1 |",
    )
    expect(checkPlanTraceability(engineeringPlan({ traceability: table })).errors).toEqual([
      "`### Traceability` row for REQ-001, AC-001 names todo 7, which is not in `## Todos`",
      "`### Traceability` row for REQ-002, AC-002 names no todo",
    ])
  })

  test("#given a table without a todo column #when checked #then the missing column is reported", () => {
    const table = "\n### Traceability\n| REQ | AC | Evidence |\n| --- | --- | --- |\n| REQ-001 | AC-001 | task-1 |\n| REQ-002 | AC-002 | task-1 |\n"
    expect(checkPlanTraceability(engineeringPlan({ traceability: table })).errors).toEqual([
      "`### Traceability` table has no todo column",
    ])
  })
})

describe("checkPlanTraceability - withdrawn ids are history", () => {
  const WITHDRAWN_PAIR = "- REQ-003: obsolete page (withdrawn)\n- AC-003 (REQ-003): obsolete acceptance (withdrawn)\n"

  test("#given a withdrawn REQ / AC pair alongside active items #when checked #then it passes and counts them as withdrawn", () => {
    const result = checkPlanTraceability(engineeringPlan({ contract: `${CONTRACT}${WITHDRAWN_PAIR}` }))
    expect(result).toMatchObject({ ok: true, errors: [], summary: { requirements: 2, acceptance_criteria: 2, withdrawn: 2 } })
  })

  test("#given a todo that still delivers a withdrawn id #when checked #then it is reported", () => {
    const lines = ENGINEERING_LINES.map((line) => (line.startsWith("Requirements:") ? "Requirements: REQ-001, REQ-002, REQ-003" : line))
    const result = checkPlanTraceability(engineeringPlan({ contract: `${CONTRACT}${WITHDRAWN_PAIR}`, todos: [todo(1, lines)] }))
    expect(result.errors).toEqual(["todo 1: REQ-003 is withdrawn; no todo may deliver it"])
  })

  test("#given a Traceability row that still names a withdrawn id #when checked #then it is reported", () => {
    const table = `${TRACEABILITY}| REQ-003 | AC-003 | 1 | task-1 |\n`
    const result = checkPlanTraceability(engineeringPlan({ contract: `${CONTRACT}${WITHDRAWN_PAIR}`, traceability: table }))
    expect(result.errors).toEqual([
      "`### Traceability` row for REQ-003, AC-003 names withdrawn REQ-003",
      "`### Traceability` row for REQ-003, AC-003 names withdrawn AC-003",
    ])
  })
})

describe("checkPlanTraceability - testing strategy", () => {
  const withLines = (replace: Record<string, string | null>) =>
    ENGINEERING_LINES.flatMap((line) => {
      const key = Object.keys(replace).find((prefix) => line.startsWith(prefix))
      if (key === undefined) return [line]
      const value = replace[key]
      return value === null ? [] : [value]
    })

  test("#given a non-unit slice whose contract names its Verification command #when checked #then it passes without a TDD line", () => {
    const lines = withLines({
      "Testing strategy:": "Testing strategy: non-unit (helm render + kubeconform + conftest)",
      "  TDD:": "  Verification: helm template chart | kubeconform -strict; PASS when exit 0 and 0 invalid resources",
    })
    expect(checkPlanTraceability(engineeringPlan({ todos: [todo(1, lines)] }))).toMatchObject({ ok: true, errors: [] })
  })

  test("#given a slice without a Testing strategy line #when checked #then it is reported", () => {
    const result = checkPlanTraceability(engineeringPlan({ todos: [todo(1, withLines({ "Testing strategy:": null }))] }))
    expect(result.errors).toEqual(["todo 1: missing `Testing strategy:` line"])
  })

  test("#given a Testing strategy that opens with neither tdd nor non-unit #when checked #then it is reported", () => {
    const result = checkPlanTraceability(
      engineeringPlan({ todos: [todo(1, withLines({ "Testing strategy:": "Testing strategy: unit + contract" }))] }),
    )
    expect(result.errors).toEqual(["todo 1: `Testing strategy:` must open with `tdd` or `non-unit`"])
  })

  test("#given a strategy whose contract line is missing #when checked #then each strategy names the line it needs", () => {
    const tddWithoutRed = checkPlanTraceability(engineeringPlan({ todos: [todo(1, withLines({ "  TDD:": null }))] }))
    expect(tddWithoutRed.errors).toEqual(["todo 1: a `tdd` slice needs a `TDD:` line in its `Engineering contract:` block"])

    const nonUnitWithoutVerification = checkPlanTraceability(
      engineeringPlan({ todos: [todo(1, withLines({ "Testing strategy:": "Testing strategy: non-unit (docs build + link check)" }))] }),
    )
    expect(nonUnitWithoutVerification.errors).toEqual([
      "todo 1: a `non-unit` slice needs a `Verification:` line in its `Engineering contract:` block",
    ])
  })
})

describe("run (CLI surface)", () => {
  test("#given resolve with a flag and a classification #when run #then the JSON carries profile, intent and classification", async () => {
    const { exitCode, output } = await run([
      "resolve",
      "--args",
      "--light add a bet type",
      "--work-type",
      "migration",
      "--complexity",
      "medium",
      "--risk",
      "high",
      "--certainty",
      "clear",
    ])
    expect(exitCode).toBe(0)
    expect(output).toMatchObject({
      profile: "critical",
      requested: "light",
      auto: "critical",
      downgrade_requires_confirmation: true,
      intent: "add a bet type",
      classification: { workType: "migration" },
    })
  })

  test("#given resolve with a partial classification #when run #then it refuses", async () => {
    await expect(run(["resolve", "--args", "x", "--risk", "high"])).rejects.toThrow(/all four/)
  })

  test("#given check-plan on a passing and a failing plan file #when run #then exit codes follow the verdict", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ulw-plan-engineering-"))
    try {
      const good = join(dir, "good.md")
      const bad = join(dir, "bad.md")
      writeFileSync(good, engineeringPlan())
      writeFileSync(bad, buildPlanSkeleton("bad", "clear"))
      await expect(run(["check-plan", good])).resolves.toMatchObject({ exitCode: 0, output: { ok: true } })
      await expect(run(["check-plan", bad])).resolves.toMatchObject({ exitCode: 1, output: { ok: false } })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
