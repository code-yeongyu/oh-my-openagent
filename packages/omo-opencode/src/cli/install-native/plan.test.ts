/// <reference types="bun-types" />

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
  test("#given a stable plugin #then it runs the script omo.dev shows, and a failed download fails the install", () => {
    const line = "curl -fsSL https://get.omo.dev/install.sh | bash"
    expect(resolveNativeInstallPlan(false, "5.1.203")).toEqual({
      command: "bash",
      args: ["-c", `set -o pipefail; ${line}`],
      manualCommand: line,
    })
  })

  test("#given Windows #then it runs the PowerShell script", () => {
    const plan = resolveNativeInstallPlan(true, "5.1.203")
    expect(plan.command).toBe("powershell")
    expect(plan.args.at(-1)).toBe("irm https://get.omo.dev/install.ps1 | iex")
    expect(plan.manualCommand).toBe("irm https://get.omo.dev/install.ps1 | iex")
  })

  test("#given a prerelease plugin #then both scripts are asked for the beta channel", () => {
    expect(resolveNativeInstallPlan(false, "5.2.0-beta.1").manualCommand).toEndWith("| bash -s -- beta")
    expect(resolveNativeInstallPlan(true, "5.2.0-beta.1").manualCommand).toEndWith(" beta")
  })
})
