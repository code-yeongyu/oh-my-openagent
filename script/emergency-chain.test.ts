import { describe, expect, test } from "bun:test"

import { type ChainDeps, ChainStopped, dispatchInputs, runChain, type State } from "./emergency-chain"

const SENPI_SHA = "a".repeat(40)
const SENPI_RELEASE = "b".repeat(40)
const OMO_DEV = "c".repeat(40)
const INCIDENT = "https://github.com/code-yeongyu/oh-my-openagent/issues/1"

const workflow = (inputs: readonly string[]) =>
  `name: Release\non:\n  workflow_dispatch:\n    inputs:\n${inputs
    .map((name) => `      ${name}:\n        description: x\n        required: false\n`)
    .join("")}\npermissions:\n  contents: read\n`

describe("dispatchInputs", () => {
  test("reads the input names of a workflow_dispatch block and nothing after it", () => {
    expect([...dispatchInputs(workflow(["version", "sha", "ci_basis_receipt"]))]).toEqual([
      "version",
      "sha",
      "ci_basis_receipt",
    ])
  })
})

function world(options: { readonly omoInputs?: readonly string[]; readonly pinnedAfterPolls?: number } = {}) {
  const calls: string[] = []
  let clock = 0
  let polls = 0
  const npm: Record<string, string[]> = { "@code-yeongyu/senpi": ["2026.11.29-4"], "omo-ai": ["5.1.88"] }
  const deps: ChainDeps = {
    run: async (command) => {
      const line = command.join(" ")
      calls.push(line)
      const ok = (stdout: string) => ({ code: 0, stdout, stderr: "" })
      if (line.includes("/compare/")) return ok("ahead")
      if (line.includes("publish-npm.yml?ref=main"))
        return ok(
          Buffer.from(workflow(["version", "sha", "ci_basis_receipt", "ci_basis_head", "force_tests"])).toString(
            "base64",
          ),
        )
      if (line.includes("publish.yml?ref=dev"))
        return ok(Buffer.from(workflow(options.omoInputs ?? ["bump", "source_sha"])).toString("base64"))
      if (line.startsWith("npm view")) return ok(JSON.stringify(npm[command[2] ?? ""] ?? []))
      if (line.startsWith("gh workflow run publish-npm.yml")) npm["@code-yeongyu/senpi"]?.push("2026.11.30")
      if (line.startsWith("gh workflow run publish.yml")) npm["omo-ai"]?.push("5.1.89")
      if (line.includes("refs/tags/v2026.11.30")) return ok(`${SENPI_RELEASE}\trefs/tags/v2026.11.30^{}`)
      if (line.includes("refs/tags/v5.1.89")) return ok(`${OMO_DEV}\trefs/tags/v5.1.89`)
      if (line.includes("contents/package.json?ref=dev")) {
        polls += 1
        const pinned = polls > (options.pinnedAfterPolls ?? 0) ? "2026.11.30" : "2026.11.29-4"
        return ok(
          Buffer.from(JSON.stringify({ devDependencies: { "@code-yeongyu/senpi": pinned } })).toString("base64"),
        )
      }
      if (line.includes("commits/dev")) return ok(OMO_DEV)
      if (line.startsWith("gh run list")) return ok("[]")
      return ok("")
    },
    now: () => clock,
    sleep: async (ms) => {
      clock += ms
    },
    log: () => {},
    tempDir: async () => "/tmp/x",
  }
  return { deps, calls }
}

const options = {
  incident: INCIDENT,
  reason: "startup crash",
  senpiSha: SENPI_SHA,
  senpiReceipt: null,
  senpiPrs: null,
  desktopVersion: "0.0.53",
  from: "queue" as const,
  dryRun: false,
  waitMinutes: 30,
}

describe("runChain", () => {
  test("a dry run plans every step on today's inputs and dispatches nothing", async () => {
    const { deps, calls } = world()
    const state = await runChain(deps, { ...options, dryRun: true }, {}, async () => {})
    expect(state.senpi).toMatchObject({ route: "pinned-sha" })
    expect(state.omo).toBeDefined()
    expect(calls.some((call) => call.includes("workflow run") || call.includes("issue comment"))).toBe(false)
  })

  test("feeds senpi's registry version and release commit into the omo pin wait and the omo dispatch", async () => {
    const { deps, calls } = world({ pinnedAfterPolls: 2 })
    const saved: State[] = []
    const state = await runChain(deps, { ...options, from: "senpi" }, {}, async (next) => {
      saved.push(next)
    }).catch((error: unknown) => error)
    // The desktop steps need a real desktop checkout; the chain stops there and names the step to resume.
    expect(state).toBeInstanceOf(ChainStopped)
    const last = saved.at(-1) ?? {}
    expect(last.senpi).toMatchObject({ version: "2026.11.30", commit: SENPI_RELEASE })
    expect(last["omo-pin"]).toMatchObject({ route: "pin-pr", source: OMO_DEV })
    expect(last.omo).toMatchObject({ version: "5.1.89", tag: "v5.1.89" })
    const senpiDispatch = calls.findIndex((call) => call.startsWith("gh workflow run publish-npm.yml"))
    const omoDispatch = calls.findIndex((call) => call.startsWith("gh workflow run publish.yml"))
    expect(calls[senpiDispatch]).toContain(`-f sha=${SENPI_SHA} -F force_tests=true`)
    expect(calls[omoDispatch]).toContain(`-f source_sha=${OMO_DEV}`)
    expect(omoDispatch).toBeGreaterThan(senpiDispatch)
  })

  test("uses omo's emergency pin input when publish.yml declares it, without waiting for a pin PR", async () => {
    const { deps, calls } = world({ omoInputs: ["bump", "emergency_pin_senpi", "emergency_reason"] })
    const state: State = { senpi: { version: "2026.11.30", commit: SENPI_RELEASE } }
    await runChain(deps, { ...options, from: "omo-pin", dryRun: true }, state, async () => {})
    expect(calls.some((call) => call.includes("contents/package.json"))).toBe(false)
  })

  test("a step that times out names the step to resume from", async () => {
    const { deps } = world({ pinnedAfterPolls: 10_000 })
    const state: State = { senpi: { version: "2026.11.30", commit: SENPI_RELEASE } }
    await expect(
      runChain(deps, { ...options, from: "omo-pin", waitMinutes: 1 }, state, async () => {}),
    ).rejects.toThrow("resume with --from omo-pin")
  })

  test("refuses an incident that is not a GitHub issue before any call", async () => {
    const { deps, calls } = world()
    await expect(runChain(deps, { ...options, incident: "slack" }, {}, async () => {})).rejects.toThrow("--incident")
    expect(calls).toEqual([])
  })
})
