/// <reference types="bun-types" />

import { describe, expect, mock, spyOn, test } from "bun:test"
import { unsafeTestValue } from "../../../../test-support/unsafe-test-value"
import * as storage from "./opencode-storage-detection"
import { isCallerOrchestrator } from "./session-utils"

const path = { id: "ses_caller" }
const recent = { path, query: { limit: 5 } }
const atlas = { info: { agent: "atlas", model: { providerID: "local", modelID: "test" } } }
const compaction = { info: { agent: "compaction" } }

async function checkCaller(session: { get?: () => Promise<unknown>; messages: () => Promise<unknown> }) {
  const sqlite = spyOn(storage, "isSqliteBackend").mockReturnValue(true)
  try {
    return await isCallerOrchestrator(path.id, unsafeTestValue({ session }))
  } finally {
    sqlite.mockRestore()
  }
}

describe("isCallerOrchestrator with SQLite storage", () => {
  for (const [agent, response, expected] of [
    ["Atlas", { data: { agent: "Atlas (Plan Executor)" } }, true],
    ["Hephaestus", { data: { agent: "hephaestus" } }, false],
    ["unwrapped Atlas", { agent: "atlas" }, true],
  ] as const) {
    test(`uses ${agent} session metadata without reading messages`, async () => {
      // given
      const get = mock(async () => response)
      const messages = mock(async () => [])

      // when
      const result = await checkCaller({ get, messages })

      // then
      expect(result).toBe(expected)
      expect(get).toHaveBeenCalledExactlyOnceWith({ path })
      expect(messages).not.toHaveBeenCalled()
    })
  }

  for (const [reason, metadata] of [
    ["the agent is compaction", { get: async () => ({ data: compaction.info }) }],
    ["the agent is missing", { get: async () => ({ data: {} }) }],
    ["get rejects", { get: () => Promise.reject(new Error("unavailable")) }],
    [
      "get throws synchronously",
      {
        get: () => {
          throw new TypeError("unavailable")
        },
      },
    ],
    ["get is absent", {}],
  ] as const) {
    test(`uses only the recent window when ${reason} and the agent is in range`, async () => {
      // given
      const messages = mock(async () => ({ data: [atlas, compaction, compaction, compaction, compaction] }))

      // when
      const result = await checkCaller({ ...metadata, messages })

      // then
      expect(result).toBe(true)
      expect(messages).toHaveBeenCalledExactlyOnceWith(recent)
    })
  }

  for (const [name, response, expected] of [
    ["a bare message array", [atlas], true],
    ["a non-array error envelope", { data: { error: "unavailable" } }, false],
    ["a short compaction tail", { data: [compaction] }, false],
  ] as const) {
    test(`does not fetch more history for ${name}`, async () => {
      // given
      const messages = mock(async () => response)

      // when
      const result = await checkCaller({ get: async () => ({}), messages })

      // then
      expect(result).toBe(expected)
      expect(messages).toHaveBeenCalledExactlyOnceWith(recent)
    })
  }

  for (const [name, tail] of [
    ["six compactions", Array.from({ length: 6 }, () => compaction)],
    ["five agent-less messages", Array.from({ length: 5 }, () => ({ info: { model: atlas.info.model } }))],
  ] as const) {
    test(`recovers the older Atlas agent behind ${name}`, async () => {
      // given
      const messages = mock(async () => [atlas, ...tail]).mockResolvedValueOnce(tail.slice(-5))

      // when
      const result = await checkCaller({ get: async () => compaction, messages })

      // then
      expect(result).toBe(true)
      expect(messages).toHaveBeenCalledTimes(2)
      expect(messages).toHaveBeenNthCalledWith(1, recent)
      expect(messages).toHaveBeenNthCalledWith(2, { path })
    })
  }
})
