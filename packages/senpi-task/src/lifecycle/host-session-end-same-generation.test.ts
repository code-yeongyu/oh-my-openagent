import { afterEach, describe, expect, test } from "bun:test"

import { resolveContext } from "./context"
import { createHostSessionProbe } from "./host-session"
import { endHostSessionChild } from "./host-session-end"
import { hostLifecycleDeps, hostSession, hostSessionRecordInput } from "./__fixtures__/host-session-fakes"
import { cleanupProjects, seedRecord, tempStore } from "./__fixtures__/lifecycle-fakes"

afterEach(cleanupProjects)

describe("endHostSessionChild same-connection generation identity (#17632)", () => {
  test("#given servingInstanceId equals record.host_session.instance_id and session is unlisted #when generationPresent is true #then confirms ended", async () => {
    // given
    const store = tempStore()
    const taskId = "st_17632b01"
    const identity = hostSession(taskId)
    const fixture = hostLifecycleDeps({ store, hostPid: 4242 })
    seedRecord(store, { ...hostSessionRecordInput(taskId, identity), status: "running", residency_state: "resident" })

    const ctx = resolveContext({
      ...fixture.deps,
      hostSessionProbe: createHostSessionProbe({
        daemonReachable: async () => true,
        liveSessionPaths: async () => [],
        liveSessionListing: async () => ({ paths: [], instanceId: identity.instance_id }),
      }),
      hostGenerationView: {
        generationPresent: async () => true,
        parkedEntryPresent: async () => false,
      },
    })

    // when
    const record = store.load(taskId)
    if (record === null) throw new Error(`missing seeded record ${taskId}`)
    const result = await endHostSessionChild(ctx, record)

    // then
    expect(result).toEqual({ kind: "ended", via: "not_listed" })
  })

  test("#given servingInstanceId differs from record.host_session.instance_id #when predecessor generationPresent is true #then returns generation_cannot_cancel", async () => {
    // given
    const store = tempStore()
    const taskId = "st_17632b02"
    const identity = hostSession(taskId)
    const fixture = hostLifecycleDeps({ store, hostPid: 4242 })
    seedRecord(store, { ...hostSessionRecordInput(taskId, identity), status: "running", residency_state: "resident" })

    const ctx = resolveContext({
      ...fixture.deps,
      hostSessionProbe: createHostSessionProbe({
        daemonReachable: async () => true,
        liveSessionPaths: async () => [],
        liveSessionListing: async () => ({ paths: [], instanceId: "successor-instance" }),
      }),
      hostGenerationView: {
        generationPresent: async () => true,
        parkedEntryPresent: async () => false,
      },
    })

    // when
    const record = store.load(taskId)
    if (record === null) throw new Error(`missing seeded record ${taskId}`)
    const result = await endHostSessionChild(ctx, record)

    // then
    expect(result).toEqual({ kind: "not_ended", reason: "generation_cannot_cancel" })
  })

  test("#given servingInstanceId is unavailable #when generationPresent is true #then stays conservative and returns generation_cannot_cancel", async () => {
    // given
    const store = tempStore()
    const taskId = "st_17632b03"
    const identity = hostSession(taskId)
    const fixture = hostLifecycleDeps({ store, hostPid: 4242 })
    seedRecord(store, { ...hostSessionRecordInput(taskId, identity), status: "running", residency_state: "resident" })

    const ctx = resolveContext({
      ...fixture.deps,
      hostSessionProbe: createHostSessionProbe({
        daemonReachable: async () => true,
        liveSessionPaths: async () => [],
      }),
      hostGenerationView: {
        generationPresent: async () => true,
        parkedEntryPresent: async () => false,
      },
    })

    // when
    const record = store.load(taskId)
    if (record === null) throw new Error(`missing seeded record ${taskId}`)
    const result = await endHostSessionChild(ctx, record)

    // then
    expect(result).toEqual({ kind: "not_ended", reason: "generation_cannot_cancel" })
  })
})
