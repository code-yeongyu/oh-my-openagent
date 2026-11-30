import { describe, expect, test } from "bun:test"

import { fsPort } from "./process-fs"
import type { Recorder } from "./recorder"

// #15784: on Windows the core joins paths with "\\", so a recorded path must still name the scenario's home as "~/..." and
// its agent dir as "/agent/...", or no scenario's expectation ever matches it.
function logging(): { readonly recorder: Recorder; readonly paths: () => readonly unknown[] } {
  const calls: { readonly args: Readonly<Record<string, unknown>> }[] = []
  return {
    recorder: {
      calls: () => [],
      record: (_port, _op, args = {}) => {
        calls.push({ args })
        return {}
      },
      given: () => ({}),
    },
    paths: () => calls.map((call) => call.args["path"]),
  }
}

describe("the fakes name a path the same way on every platform", () => {
  test("#given Windows-shaped roots #when the fake file system reads under them #then the recorded paths are ~/... and /agent/...", async () => {
    const { recorder, paths } = logging()
    const fs = fsPort(recorder, { home: "C:\\Users\\qa", agentDir: "C:\\Users\\qa\\.omo\\agent" })
    await fs.read("C:\\Users\\qa\\.omo\\omo.jsonc")
    await fs.read("C:\\Users\\qa\\.omo\\agent\\settings.json")
    expect(paths()).toEqual(["~/.omo/omo.jsonc", "/agent/settings.json"])
  })
})
