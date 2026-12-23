import { expect, test } from "bun:test"

import { findEngine } from "./engine-command"

test("no engine starts on a macOS its helpers cannot load on, also not one the user named", async () => {
  const macOS13 = { platform: "darwin", arch: "arm64", release: "22.6.0", packageDirs: [] }

  for (const enginePath of [undefined, "/engine"]) {
    await expect(findEngine(enginePath, macOS13)).rejects.toMatchObject({
      code: "COMPUTER_ENGINE_UNAVAILABLE",
      message: expect.stringContaining("macOS 14"),
    })
  }
  expect(await findEngine("/engine", { ...macOS13, release: "23.0.0" })).toEqual({ path: "/engine" })
})
