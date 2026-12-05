import { describe, expect, test } from "bun:test"

import { configFilesPort, fsPort } from "./process-fs"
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

// C12b (#15784): seeded text names the home as "~/" and the agent dir as "/agent/". Put back inside a JSON string, a
// Windows root's backslashes must be escaped, or the edit record no longer parses and config.revert answers
// receipt_not_found where the scenario expects its effect.
describe("seeded JSON names a Windows root as a valid string", () => {
  test("a recorded target and a native lookup refer to one file and seed it only once", () => {
    const { recorder, paths } = logging()
    const roots = { home: "C:\\Users\\qa", agentDir: "C:\\Users\\qa\\.omo\\agent" }
    const files = configFilesPort(recorder, roots)
    const target = `${roots.home}/.omo/omo.jsonc`
    const native = `${roots.home}\\.omo\\omo.jsonc`

    files.createDurably(target, "first", 0o600)
    expect(files.readFileSync(native, "utf-8")).toBe("first")
    files.remove(native)
    expect(files.existsSync(target)).toBe(false)
    // Seed, create, remove. Reading the same file by its other spelling does not seed a second file.
    expect(paths()).toEqual(["~/.omo/omo.jsonc", "~/.omo/omo.jsonc", "~/.omo/omo.jsonc"])
  })

  test("#given Windows-shaped roots and a seeded edit record #when the record is read #then it parses to the roots' own paths", () => {
    const record = JSON.stringify({ target: "~/.omo/omo.jsonc", root: "~", backup: "/agent/omo.jsonc.bak" })
    const recorder: Recorder = {
      calls: () => [],
      record: () => ({ result: record }),
      given: () => ({}),
    }
    const files = configFilesPort(recorder, { home: "C:\\Users\\qa", agentDir: "C:\\Users\\qa\\.omo\\agent" })
    expect(
      JSON.parse(files.readFileSync("C:\\Users\\qa\\.omo\\agent\\omo-sdk\\config-edits\\x.json", "utf-8")),
    ).toEqual({
      target: "C:\\Users\\qa/.omo/omo.jsonc",
      root: "C:\\Users\\qa",
      backup: "C:\\Users\\qa\\.omo\\agent/omo.jsonc.bak",
    })
  })
})
