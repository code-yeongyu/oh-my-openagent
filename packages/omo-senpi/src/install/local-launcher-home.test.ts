import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { realpathSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { useInstallSandboxes } from "./install-test-fixture"
import { renderLocalLauncher } from "./local-launcher"

const newSandbox = useInstallSandboxes()

function launch(args: string[], overrides: Record<string, string> = {}) {
  const sandbox = newSandbox()
  const { root, homeDir } = sandbox
  const pluginPath = join(root, "plugin")
  const senpiCliPath = join(root, "cli.mjs")
  const launcher = join(root, "omo.mjs")
  writeFileSync(launcher, renderLocalLauncher({ pluginPath, senpiCliPath }))
  writeFileSync(
    senpiCliPath,
    `
    const { OMO_HOME, OMO_CODING_AGENT_DIR, SENPI_CODING_AGENT_DIR } = process.env
    console.log(JSON.stringify({ argv: process.argv.slice(2), OMO_HOME, OMO_CODING_AGENT_DIR, SENPI_CODING_AGENT_DIR }))
  `,
  )
  const env = sandbox.spawnEnv()
  delete env.OMO_CODING_AGENT_DIR
  delete env.SENPI_CODING_AGENT_DIR
  delete env.PI_CODING_AGENT_DIR
  const result = spawnSync(process.execPath, [launcher, ...args], {
    cwd: root,
    env: { ...env, ...overrides },
    encoding: "utf8",
  })
  return { ...result, root: realpathSync(root), homeDir, pluginPath }
}

describe("#given the standalone local launcher", () => {
  test("#when home flags surround the command #then the last one before -- selects the profile", () => {
    const run = launch(["--omo-home", "one", "say", "--omo-home=two", "--", "--omo-home", "three"], { OMO_HOME: "old" })
    const home = join(run.root, "two")
    expect(run.status).toBe(0)
    expect(JSON.parse(run.stdout)).toEqual({
      argv: ["--extension", run.pluginPath, "say", "--", "--omo-home", "three"],
      OMO_HOME: home,
      OMO_CODING_AGENT_DIR: join(home, "agent"),
      SENPI_CODING_AGENT_DIR: join(home, "agent"),
    })
  })

  test.each([
    [" ./omo ", "./senpi", "./pi", "omo"],
    ["  ", " ./senpi ", "./pi", "senpi"],
    ["", "  ", " ./pi ", "pi"],
  ])("#when the first nonblank override is %s, %s, %s #then both pins resolve to %s", (omo, senpi, pi, pin) => {
    const run = launch(["say", "--omo-home", "named"], {
      OMO_CODING_AGENT_DIR: omo,
      SENPI_CODING_AGENT_DIR: senpi,
      PI_CODING_AGENT_DIR: pi,
    })
    expect(run.status).toBe(0)
    expect(JSON.parse(run.stdout)).toEqual({
      argv: ["--extension", run.pluginPath, "say"],
      OMO_HOME: join(run.root, "named"),
      OMO_CODING_AGENT_DIR: join(run.root, pin),
      SENPI_CODING_AGENT_DIR: join(run.root, pin),
    })
  })

  test("#when no profile is selected #then the spawned engine uses the canonical home", () => {
    const run = launch(["say"])
    const agent = join(run.homeDir, ".omo", "agent")
    expect(run.status).toBe(0)
    expect(JSON.parse(run.stdout)).toMatchObject({ OMO_CODING_AGENT_DIR: agent, SENPI_CODING_AGENT_DIR: agent })
  })

  for (const args of [["--omo-home"], ["--omo-home= "], ["--omo-home", "--version"]]) {
    test(`#when ${args.join(" ")} lacks a directory #then usage fails before dispatch`, () => {
      const run = launch(args)
      expect(run.status).toBe(2)
      expect(run.stderr).toContain("--omo-home needs a directory")
      expect(run.stdout).toBe("")
    })
  }

  test("#when a home precedes update #then the launcher still handles its own update", () => {
    const run = launch(["--omo-home", "named", "update"])
    expect(run.status).toBe(0)
    expect(run.stdout.trim()).toBe("omo is updated via bun: bun add -g --trust omo-ai")
  })
})
