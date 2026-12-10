import { describe, expect, test } from "bun:test"

import { createInstalledEngineReader, installedEngineFromVersionText } from "./installed-engine"
import { INSTALLED_LAUNCHER_ENV } from "./installed-launcher-env"

const LAUNCHER = "/opt/installed/omo-launcher"

describe("installedEngineFromVersionText reads the engine an installed omo names in `omo --version`", () => {
  test.each([
    ["omo 5.1.101 (engine: senpi 2026.12.9; scheme nodef)", "2026.12.9"],
    ["omo 5.1.101 (engine: senpi 2026.12.9+1796900000.6cbd012; scheme epoch)", "2026.12.9+1796900000.6cbd012"],
    ["omo 5.1.78 (engine: senpi 2026.11.19-4)", "2026.11.19-4"],
  ])("#given %s #when read #then the engine is %s", (text, engine) => {
    expect(installedEngineFromVersionText(text)).toBe(engine)
  })

  test("#given a dev build's lines or an unreadable answer #when read #then no engine is named", () => {
    expect(
      installedEngineFromVersionText(
        "omob dev build\nomo   2a41028 2026-11-30T01:00:00Z (dev)\nsenpi 6cbd012 x (main)",
      ),
    ).toBeUndefined()
    expect(installedEngineFromVersionText("failed")).toBeUndefined()
  })
})

describe("createInstalledEngineReader asks the installed launcher once per installed file", () => {
  function reader(identity: () => string | undefined, answer: () => Promise<string>) {
    const runs: string[] = []
    const read = createInstalledEngineReader({
      identity: async () => identity(),
      run: (launcher) => {
        runs.push(launcher)
        return answer()
      },
    })
    return { read, runs }
  }

  test("#given no installed launcher, or one that is not an absolute path #when read #then nothing runs and no version is known", async () => {
    const { read, runs } = reader(
      () => "1",
      async () => "omo 1 (engine: senpi 2026.12.9)",
    )
    expect(await read({})).toBeUndefined()
    expect(await read({ [INSTALLED_LAUNCHER_ENV]: "omo" })).toBeUndefined()
    expect(runs).toEqual([])
  })

  test("#given the same installed file #when read twice #then the launcher runs once; a replaced file is asked again", async () => {
    let file = "a"
    let engine = "2026.12.9"
    const { read, runs } = reader(
      () => file,
      async () => `omo 1 (engine: senpi ${engine})`,
    )
    const env = { [INSTALLED_LAUNCHER_ENV]: LAUNCHER }
    expect(await read(env)).toBe("2026.12.9")
    expect(await read(env)).toBe("2026.12.9")
    expect(runs).toEqual([LAUNCHER])
    file = "b"
    engine = "2026.12.10"
    expect(await read(env)).toBe("2026.12.10")
    expect(runs).toEqual([LAUNCHER, LAUNCHER])
  })

  test("#given a launcher that is gone or fails #when read #then no version is known", async () => {
    const gone = reader(
      () => undefined,
      async () => "omo 1 (engine: senpi 2026.12.9)",
    )
    expect(await gone.read({ [INSTALLED_LAUNCHER_ENV]: LAUNCHER })).toBeUndefined()
    expect(gone.runs).toEqual([])
    const failing = reader(
      () => "1",
      () => Promise.reject(new Error("spawn failed")),
    )
    expect(await failing.read({ [INSTALLED_LAUNCHER_ENV]: LAUNCHER })).toBeUndefined()
  })
})
