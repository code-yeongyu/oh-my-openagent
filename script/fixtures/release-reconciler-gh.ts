import { rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import type { FakeGhFaults } from "./release-reconciler-gh-driver.ts"

export type { FakeGhFaults }
export type StaleHeadHookOptions = FakeGhFaults

const driverPath = fileURLToPath(new URL("./release-reconciler-gh-driver.ts", import.meta.url))

export function writeFakeGhShim(binDir: string): void {
  const bunBin = process.execPath
  writeFileSync(
    join(binDir, "gh"),
    `#!/bin/sh
set -eu
exec "${bunBin}" "${driverPath}" "$@"
`,
    { mode: 0o755 },
  )
}

export function resetFakeGhState(fixtureRoot: string): void {
  rmSync(join(fixtureRoot, "gh-driver-state.json"), { force: true })
  rmSync(join(fixtureRoot, "rest-calls"), { force: true })
}

export function installStaleHeadHook(fixtureRoot: string, options: StaleHeadHookOptions): void {
  rmSync(join(fixtureRoot, "gh-driver-state.json"), { force: true })
  writeFileSync(join(fixtureRoot, "gh-faults.json"), JSON.stringify(options))
}
