import { describe, expect, test } from "bun:test"

import { runEffectScenarios } from "./conformance-run"
import { allRows, loadDomainFiles } from "./registry"
import { runs as syncRuns } from "./runs/sync"

// The SDK gate owner's two conditions on the `{ "$callback": <answer> }` marker (#15601): the answer is part of the
// scenario's recorded input, and a changed answer changes the recorded effect, so the gate can still fail on it.
const rows = allRows(loadDomainFiles())
const recovers = syncRuns.find((run) => run.scenario.id === "sync.recover/recovers-and-turns-sync-on")
const declines = syncRuns.find((run) => run.scenario.id === "sync.recover/declined-at-confirm")

const recoveryCalls = (observed: readonly { readonly port: string; readonly op: string }[]) =>
  observed.filter((call) => call.port === "session" && call.op === "sync.recover").length

describe("a scripted callback answer in the effect runner", () => {
  test("#given confirm's true and false scenarios #then each records its answer in the evidence input", async () => {
    if (recovers === undefined || declines === undefined)
      throw new Error("the sync.recover confirm scenarios are missing")
    const [yes, no] = await runEffectScenarios(rows, [recovers, declines])
    expect(yes?.input["confirm"]).toEqual({ $callback: true })
    expect(no?.input["confirm"]).toEqual({ $callback: false })
  })

  test("#given the same scenario with confirm's answer flipped to false #then the recorded effect changes: cancelled and no recovery", async () => {
    if (recovers === undefined) throw new Error("the sync.recover effect scenario is missing")
    const flipped = { ...recovers, scenario: { ...recovers.scenario, input: { confirm: { $callback: false } } } }
    const [yes, no] = await runEffectScenarios(rows, [recovers, flipped])
    expect(recoveryCalls(yes?.observed ?? [])).toBe(1)
    expect(recoveryCalls(no?.observed ?? [])).toBe(0)
    expect(no?.code).toBe("cancelled")
  })
})
