/// <reference types="bun-types" />

import { expect, it } from "bun:test"
import { join } from "node:path"

const PROBE = join(import.meta.dir, "testing", "bundled-config-loader-probe.ts")

it("#given the built bundles in a fresh process #when the extension registers #then only omo.js builds the config schemas, and the task component still sees a later config edit", async () => {
  const child = Bun.spawn({ cmd: [process.execPath, "run", PROBE], stdout: "pipe", stderr: "pipe", env: process.env })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  expect(exitCode, stderr).toBe(0)

  const result: unknown = JSON.parse(stdout.trim().split("\n").at(-1) ?? "")

  expect(result).toEqual({
    schemasBuilt: { omo: expect.any(Number), task: 0 },
    beforeEdit: "registry_unavailable",
    afterEdit: "config_invalid",
  })
  // Without this, a detector that sees nothing would pass the zero above.
  expect(result).not.toMatchObject({ schemasBuilt: { omo: 0 } })
})
