import { afterEach, describe, expect, test } from "bun:test"
import { lstatSync, readFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import {
  createFixture,
  NODE,
  NODELESS_SYSTEM_DIRS,
  NODELESS_UNAVAILABLE,
  nodelessEnv,
  removeFixtureRoots,
  stageInstalledPackage,
} from "./bun-bin-shim.fixture"

afterEach(removeFixtureRoots)

/**
 * Stages the tree `bun add -g` (or `npm i -g`) just linked, runs its postinstall on a PATH without
 * node, and checks the bin stays a symlink and `omo` starts on bun with that same node-less PATH.
 */
function expectPostinstallLeavesANodelessOmo(layout: "bun-global" | "npm-global" = "bun-global") {
  // given: the bin is the stock symlink to the entrypoint, whose `#!/usr/bin/env node` cannot start
  // where node is not on PATH
  const fixture = createFixture(layout, layout)
  stageInstalledPackage(fixture)
  const env = nodelessEnv(fixture)
  const stock = spawnSync(fixture.binPath, ["--version"], { encoding: "utf8", env })
  expect(stock.status).toBe(127)

  // when: bun runs the package's postinstall right after linking; with no node on PATH, bun runs
  // the script's `node` itself
  const postinstall = spawnSync(process.execPath, ["run", "postinstall"], {
    cwd: fixture.packageRoot,
    encoding: "utf8",
    env,
  })

  // then
  expect(postinstall.status).toBe(0)
  expect(lstatSync(fixture.binPath).isSymbolicLink()).toBe(true)
  const launched = spawnSync(fixture.binPath, ["--version"], { encoding: "utf8", env })
  expect(launched.status).toBe(42)
  expect(readFileSync(fixture.markerFile, "utf8")).toBe("fake-bun-ran")
  return { fixture, env }
}

describe("#given an npm i -g install whose postinstall ran, on a machine without node (#15865)", () => {
  test.skipIf(NODELESS_UNAVAILABLE)("#then omo falls back to bun", () => {
    expectPostinstallLeavesANodelessOmo("npm-global")
  })
})

describe("#given a bun add -g update on a machine without node (#9293)", () => {
  test.skipIf(NODELESS_UNAVAILABLE)("#then bun's postinstall leaves an omo that starts without node", () => {
    expectPostinstallLeavesANodelessOmo()
  })

  // #15865: with neither runtime the prepared bin names the fix instead of `env: node: not found`.
  test.skipIf(NODELESS_UNAVAILABLE)("#then with no runtime at all it exits 127 with one line naming the fix", () => {
    const { fixture, env } = expectPostinstallLeavesANodelessOmo()
    const bare = spawnSync(fixture.binPath, ["--version"], {
      encoding: "utf8",
      env: { ...env, PATH: NODELESS_SYSTEM_DIRS, BUN_INSTALL: fixture.root },
    })
    expect(bare.status).toBe(127)
    expect(bare.stderr).toContain("https://get.omo.dev/install.sh")
    expect(bare.stderr.trim().split("\n")).toHaveLength(1)
  })

  // A test run started from a package script inherits NODE and npm_node_execpath pointing at a real
  // node; the node-less machine must stay node-less anyway (#10419).
  for (const name of ["NODE", "npm_node_execpath"] as const) {
    test.skipIf(NODELESS_UNAVAILABLE || NODE === undefined)(
      `#then it still holds when the parent exported ${name}`,
      () => {
        const previous = process.env[name]
        process.env[name] = NODE
        try {
          expectPostinstallLeavesANodelessOmo()
        } finally {
          if (previous === undefined) delete process.env[name]
          else process.env[name] = previous
        }
      },
    )
  }
})
