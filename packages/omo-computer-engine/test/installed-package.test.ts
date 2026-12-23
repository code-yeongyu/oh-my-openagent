import { mkdtempSync, readlinkSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import { afterEach, beforeAll, expect, test, vi } from "vitest"

import { createComputerTools } from "../../omo-computer-tool/src/index.ts"
import { buildEngine, realEngine } from "../../omo-computer-sdk/test/real-engine.ts"
import { stageComputerEngine } from "../scripts/stage.ts"
import { computerEnginePayloadDir, isComputerEngineHost, locateComputerEngine } from "../src/index.ts"

const host = `${process.platform}-${process.arch}`

let built = ""
beforeAll(() => {
  built = buildEngine()
}, 600_000)

const open: (() => unknown)[] = []
afterEach(async () => {
  vi.unstubAllEnvs()
  for (const close of open.splice(0).toReversed()) await close()
})

// The macOS engine needs its compiled helpers beside it, and no other system has a package yet.
test.runIf(process.platform === "linux")("the installed engine starts from its package and types", async () => {
  if (!isComputerEngineHost(host)) throw new Error(`no engine for ${host}`)
  const packageDir = mkdtempSync(join(tmpdir(), "omo-computer-package-"))
  open.push(() => rmSync(packageDir, { recursive: true, force: true }))
  stageComputerEngine(host, dirname(built), join(packageDir, computerEnginePayloadDir(host)))
  vi.stubEnv("OMO_PACKAGE_DIR", packageDir)

  const located = locateComputerEngine()
  if ("refusal" in located) throw new Error(located.refusal.message)
  const subject = await realEngine(located.path)
  open.push(() => subject.dispose())

  expect(readlinkSync(`/proc/${subject.pid}/exe`)).toBe(
    join(packageDir, "native/prebuilds", host, "omo-computer-engine"),
  )
  const { dispatch } = createComputerTools(subject.engine)
  const typed = await dispatch("installed", {
    action: "call",
    chain: [
      { method: "window", args: ["101"] },
      { method: "type", args: ["from the package"] },
    ],
  })
  expect(typed).not.toHaveProperty("failure")
  expect(await subject.delivered()).toEqual(["text from the package"])
})
