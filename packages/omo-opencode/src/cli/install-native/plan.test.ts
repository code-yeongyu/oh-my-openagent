/// <reference types="bun-types" />

import { readFileSync } from "node:fs"
import { describe, expect, test } from "bun:test"
import packageJson from "../../../../../package.json" with { type: "json" }
import { formatNativeInstallEntryCommand, resolveNativeInstallPlan } from "./plan"

describe("formatNativeInstallEntryCommand channel tag", () => {
  test("#given a prerelease plugin #when the installer command is formatted #then it pins the beta tag", () => {
    // given
    const version = "5.0.0-beta.89"

    // when
    const bunCommand = formatNativeInstallEntryCommand(true, version)
    const npmCommand = formatNativeInstallEntryCommand(false, version)

    // then
    expect(bunCommand).toBe("bunx oh-my-openagent@beta install --platform=native")
    expect(npmCommand).toBe("npx oh-my-openagent@beta install --platform=native")
  })

  test("#given a stable plugin #when the installer command is formatted #then it carries no tag", () => {
    // given
    const version = "5.0.0"

    // when
    const command = formatNativeInstallEntryCommand(true, version)

    // then
    expect(command).toBe("bunx oh-my-openagent install --platform=native")
  })

  test("#given no explicit version #when the installer command is formatted #then it follows the bundled plugin version", () => {
    // given
    const expected = formatNativeInstallEntryCommand(true, packageJson.version)

    // when
    const command = formatNativeInstallEntryCommand(true)

    // then
    expect(command).toBe(expected)
  })
})

describe("resolveNativeInstallPlan", () => {
  const shipped = (name: string) =>
    readFileSync(new URL(`../../../../get-worker/scripts/${name}`, import.meta.url), "utf8")

  test("#given a stable plugin #then it runs the shipped script, and names the line omo.dev shows", () => {
    expect(resolveNativeInstallPlan(false, "5.1.203")).toEqual({
      command: "bash",
      args: [],
      scriptArgs: [],
      script: { fileName: "install.sh", text: shipped("install.sh") },
      manualCommand: "curl -fsSL https://get.omo.dev/install.sh | bash",
    })
  })

  test("#given Windows #then it runs the shipped script with Windows' own PowerShell, by its full path", () => {
    expect(resolveNativeInstallPlan(true, "5.1.203", { SYSTEMROOT: "D:\\Win" })).toEqual({
      command: "D:\\Win\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
      args: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File"],
      scriptArgs: [],
      script: { fileName: "install.ps1", text: shipped("install.ps1") },
      manualCommand: "irm https://get.omo.dev/install.ps1 | iex",
    })
  })

  test("#given a Windows directory that is missing or relative #then PowerShell still has a full path", () => {
    for (const environment of [{}, { SystemRoot: "Windows" }, { SystemRoot: "" }])
      expect(resolveNativeInstallPlan(true, "5.1.203", environment).command).toBe(
        "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
      )
  })

  test("#given a prerelease plugin #then both scripts are asked for the beta channel", () => {
    const [unix, windows] = [false, true].map((isWindows) => resolveNativeInstallPlan(isWindows, "5.2.0-beta.1"))
    expect(unix).toMatchObject({ scriptArgs: ["beta"], manualCommand: expect.stringMatching(/\| bash -s -- beta$/) })
    expect(windows).toMatchObject({ scriptArgs: ["beta"], manualCommand: expect.stringMatching(/ beta$/) })
  })
})
