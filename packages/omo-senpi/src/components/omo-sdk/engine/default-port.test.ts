import { describe, expect, test } from "bun:test"
import { createRequire } from "node:module"

import { atLeast, defaultEnginePort, installedEngine } from "./default-port"

// LEAD condition 3 on #15878: an engine older than the pinned one is refused before its models.list runs.
describe("the engine port's version gate", () => {
  test.each([
    ["2026.11.30-3", "2026.11.30-3", true],
    ["2026.11.30-4", "2026.11.30-3", true],
    ["2026.12.1", "2026.11.30-3", true],
    ["2026.11.30", "2026.11.30-3", false],
    ["2026.11.29-9", "2026.11.30-3", false],
    ["2025.12.31-99", "2026.1.1", false],
    ["not-a-version", "2026.11.30-3", false],
  ])("#given engine %s and pin %s #then it is at least the pin: %p", (installed, pin, expected) => {
    expect(atLeast(installed, pin)).toBe(expected)
  })

  test("#given an engine older than the pin #when models.list is asked #then it refuses engine_outdated and never lists", async () => {
    // given
    const calls: unknown[] = []
    const port = defaultEnginePort(
      "2026.12.1",
      () => "2026.11.30-3",
      async (input) => {
        calls.push(input)
        return { kind: "ok", value: { models: [] } }
      },
    )

    // when
    const answer = await port.models.list({ available: true })

    // then
    expect(answer).toMatchObject({
      kind: "error",
      error: { code: "engine_outdated", details: { installed: "2026.11.30-3", required: "2026.12.1" } },
    })
    expect(calls).toEqual([])
  })

  test("#given the engine this package installs #then the gate reads its own manifest's version", () => {
    const manifest = createRequire(import.meta.url)("@code-yeongyu/senpi/package.json") as { version: string }
    expect(installedEngine()).toBe(manifest.version)
  })
})
