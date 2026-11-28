import { describe, expect, test } from "bun:test"
import { loadOmoSdk, OmoBindError, reviewedEdit } from "./index.ts"
import type { ConfigPort, EditReceipt, OmoError, OmoResult, OmoSdkPort, PolicyCheck, PolicyFinding } from "./index.ts"

type CheckCall = Parameters<ConfigPort["check"]>[0]
type EditCall = Parameters<ConfigPort["edit"]>[0]

const finding = (rule: PolicyFinding["rule"], severity: PolicyFinding["severity"]): PolicyFinding => ({
  rule,
  severity,
  path: "categories.deep-low.model",
  message: `${rule} tripped`,
  next_action: "show it to the user",
})

const receipt: EditReceipt = {
  id: "0".repeat(32),
  file: "omo_project",
  before_sha256: "a".repeat(64),
  after_sha256: "b".repeat(64),
  changed_paths: ["categories.deep-low.model"],
  findings: [],
  created: false,
}

const refusal = (code: string): OmoError => ({ code, message: code, next_action: "report it" })

const unused = (): never => {
  throw new Error("not called by reviewedEdit")
}

function fakeSdk(answers: {
  readonly check: OmoResult<PolicyCheck>
  readonly edit?: OmoResult<{ readonly receipt: EditReceipt }>
}): { readonly sdk: OmoSdkPort; readonly checks: CheckCall[]; readonly edits: EditCall[] } {
  const checks: CheckCall[] = []
  const edits: EditCall[] = []
  const config: ConfigPort = {
    status: unused,
    explain: unused,
    modelSwaps: unused,
    revert: unused,
    check: async (options) => {
      checks.push(options)
      return answers.check
    },
    edit: async (options) => {
      edits.push(options)
      return answers.edit ?? { kind: "ok", value: { receipt } }
    },
  }
  return { sdk: { config }, checks, edits }
}

const deepLow = { path: "categories.deep-low.model", value: "anthropic/claude-opus-5-5" } as const

describe("reviewedEdit", () => {
  test("#given only a warning #when the edit runs #then it writes and answers the findings with the receipt", async () => {
    // given
    const warning = finding("deep_family", "warn")
    const { sdk, checks, edits } = fakeSdk({ check: { kind: "ok", value: { findings: [warning] } } })

    // when
    const result = await reviewedEdit(sdk, { file: "omo_project", edits: [deepLow] })

    // then
    expect(result).toEqual({ kind: "edited", findings: [warning], receipt })
    expect(checks).toEqual([{ edits: [{ ...deepLow, scope: "project" }] }])
    expect(edits).toEqual([{ file: "omo_project", edits: [deepLow], acknowledge: [] }])
  })

  test("#given a block rule nobody accepted #when the edit runs #then nothing is written and the rule is named", async () => {
    // given
    const block = finding("deep_low_changed", "block")
    const warning = finding("deep_family", "warn")
    const { sdk, edits } = fakeSdk({ check: { kind: "ok", value: { findings: [block, warning] } } })

    // when
    const result = await reviewedEdit(sdk, { file: "omo_project", edits: [deepLow] })

    // then
    expect(result).toEqual({ kind: "blocked", findings: [block, warning], blocking: [block] })
    expect(edits).toEqual([])
  })

  test("#given a block rule the user accepted #when the edit runs #then it writes with that rule acknowledged", async () => {
    // given
    const block = finding("deep_low_changed", "block")
    const { sdk, edits } = fakeSdk({ check: { kind: "ok", value: { findings: [block] } } })

    // when
    const result = await reviewedEdit(sdk, { file: "omo_project", edits: [deepLow], acknowledge: ["deep_low_changed"] })

    // then
    expect(result.kind).toBe("edited")
    expect(edits.map((call) => call.acknowledge)).toEqual([["deep_low_changed"]])
  })

  test("#given the check refuses #when the edit runs #then nothing is written and the check's error is answered", async () => {
    // given
    const error = refusal("path_not_allowed")
    const { sdk, edits } = fakeSdk({ check: { kind: "error", error } })

    // when
    const result = await reviewedEdit(sdk, { file: "omo_user", edits: [deepLow] })

    // then
    expect(result).toEqual({ kind: "refused", step: "check", findings: [], error })
    expect(edits).toEqual([])
  })

  test("#given the file already holds the value #when the edit runs #then it answers unchanged", async () => {
    // given
    const { sdk } = fakeSdk({
      check: { kind: "ok", value: { findings: [] } },
      edit: { kind: "error", error: refusal("unchanged") },
    })

    // when
    const result = await reviewedEdit(sdk, { file: "omo_user", edits: [deepLow] })

    // then
    expect(result).toEqual({ kind: "unchanged", findings: [] })
  })

  test("#given the write is refused #when the edit runs #then the refusal is answered with the step", async () => {
    // given
    const error = refusal("invalid_config")
    const { sdk } = fakeSdk({ check: { kind: "ok", value: { findings: [] } }, edit: { kind: "error", error } })

    // when
    const result = await reviewedEdit(sdk, { file: "omo_user", edits: [deepLow] })

    // then
    expect(result).toEqual({ kind: "refused", step: "edit", findings: [], error })
  })

  test("#given an engine settings file #when the edit runs #then the check and the edit take the same engine: paths", async () => {
    // given
    const { sdk, checks, edits } = fakeSdk({ check: { kind: "ok", value: { findings: [] } } })
    const compactionOff = [
      { path: "engine:compaction.enabled", value: false },
      { path: "engine:compaction.speculativeEnabled", value: false },
    ]

    // when
    await reviewedEdit(sdk, { file: "engine_global", edits: compactionOff, acknowledge: ["speculative_compaction"] })

    // then
    expect(checks).toEqual([{ edits: compactionOff.map((edit) => ({ ...edit, scope: "user" })) }])
    expect(edits).toEqual([{ file: "engine_global", edits: compactionOff, acknowledge: ["speculative_compaction"] }])
  })
})

describe("loadOmoSdk", () => {
  const sdk: OmoSdkPort = fakeSdk({ check: { kind: "ok", value: { findings: [] } } }).sdk

  test("#given the SDK module #when loading #then the SDK is created with the caller's env and project directory", () => {
    // given
    const seen: unknown[] = []
    const sdkModule = {
      createOmoSdk: (options: unknown) => {
        seen.push(options)
        return sdk
      },
    }

    // when
    const withCwd = loadOmoSdk(sdkModule, { HOME: "/home/a" }, "/project")
    const withoutCwd = loadOmoSdk(sdkModule, { HOME: "/home/a" })

    // then
    expect([withCwd, withoutCwd]).toEqual([sdk, sdk])
    expect(seen).toEqual([{ env: { HOME: "/home/a" }, cwd: "/project" }, { env: { HOME: "/home/a" } }])
  })

  test("#given a module without createOmoSdk #when loading #then it throws a typed error with a next action", () => {
    // given
    const load = (): unknown => loadOmoSdk({}, {})

    // when / then
    expect(load).toThrow(OmoBindError)
    expect(load).toThrow("does not export createOmoSdk")
  })

  test("#given createOmoSdk answers no config API #when loading #then it throws the same typed error", () => {
    // given
    const load = (): unknown => loadOmoSdk({ createOmoSdk: () => ({}) }, {})

    // when / then
    expect(load).toThrow(OmoBindError)
  })
})
