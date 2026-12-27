import { describe, expect, test } from "bun:test"

import { createExecutionModeGate, type ExecutionMode } from "./execution-mode"

function pendingAdmission() {
  const admission = Promise.withResolvers<boolean>()
  const probe = Promise.withResolvers<ExecutionMode>()
  const events: string[] = []
  let probes = 0
  const gate = createExecutionModeGate(
    () => {
      events.push("probe")
      return ++probes === 1 ? probe.promise : Promise.resolve("in-process")
    },
    {
      admit: () => {
        events.push("admit")
        return admission.promise
      },
      onWarmFailure: () => events.push("failed"),
    },
  )
  return { admission, probe, gate, events }
}

describe("host pre-warm during task store admission", () => {
  test("#given two pending spawns #when a warm starts before admission completes #then both reuse its answer", async () => {
    // given
    const { gate, admission, probe, events } = pendingAdmission()
    const spawns = Promise.all([gate.ensure(), gate.ensure()])
    const warm = gate.warm()

    // when
    admission.resolve(true)
    probe.resolve("process")
    await warm

    // then
    expect(await spawns).toEqual(["process", "process"])
    expect(gate.current()).toBe("process")
    expect(await gate.ensure()).toBe("process")
    expect(events).toEqual(["admit", "admit", "probe"])
  })

  test("#given an admitted spawn #when the overlapping warm fails #then it retries only the probe", async () => {
    // given
    const { gate, admission, probe, events } = pendingAdmission()
    const spawn = gate.ensure()
    const warm = gate.warm()

    // when
    admission.resolve(true)
    probe.reject(new Error("host not ready"))
    await warm

    // then
    expect(await spawn).toBe("in-process")
    expect(gate.current()).toBe("in-process")
    expect(events).toEqual(["admit", "probe", "failed", "probe"])
  })

  test("#given a pending warm #when admission refuses #then the spawn routes to the host without settling", async () => {
    // given
    const { gate, admission, probe, events } = pendingAdmission()
    const spawn = gate.ensure()
    const warm = gate.warm()

    // when
    admission.resolve(false)

    // then
    expect(await spawn).toBe("process")
    expect(gate.current()).toBeUndefined()
    probe.resolve("in-process")
    await warm
    expect(await gate.ensure()).toBe("in-process")
    expect(events).toEqual(["admit", "probe"])
  })
})
