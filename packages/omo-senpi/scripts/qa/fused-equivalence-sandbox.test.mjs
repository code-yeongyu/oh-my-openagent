import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { isTelemetryClientEnabled } from "../../../telemetry-core/src/injected-client.ts"
import { createOmoNativeProductConfig } from "../../src/components/telemetry/product-identity.ts"
import { prepareCaseSandbox } from "./fused-equivalence-sandbox.mjs"

const roots = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

/** A run as the senpi harness's startCaseRun hands it over: its env opts out of senpi's telemetry only. */
function harnessRun(parent = tmpdir()) {
  const dir = mkdtempSync(join(parent, "eq-omo-sandbox-"))
  roots.push(dir)
  const box = { dir, agentDir: join(dir, "agent"), cwd: join(dir, "work") }
  mkdirSync(box.agentDir, { recursive: true })
  mkdirSync(box.cwd, { recursive: true })
  return { box, childPath: "/usr/bin:/bin", env: { HOME: dir, PI_OFFLINE: "1", PI_TELEMETRY: "0" } }
}

const pluginTelemetryOn = (env) => isTelemetryClientEnabled({ env, product: createOmoNativeProductConfig() })

describe("prepareCaseSandbox", () => {
  test("#given a sandbox under a directory that holds an instruction file #when a case sandbox is prepared #then it refuses, so the file can never reach a recorded prompt (omo#14904)", () => {
    const parent = mkdtempSync(join(tmpdir(), "eq-omo-home-"))
    roots.push(parent)
    writeFileSync(join(parent, "AGENTS.md"), "# operator instructions\n")
    const run = harnessRun(parent)

    expect(() => prepareCaseSandbox(run, {})).toThrow(/instruction file/)
  })

  test("#given the harness env, which leaves the plugin's telemetry on #when a case sandbox is prepared #then the CLI child's plugin telemetry is off", () => {
    const run = harnessRun()
    expect(pluginTelemetryOn(run.env)).toBe(true)

    prepareCaseSandbox(run, {})

    expect(pluginTelemetryOn(run.env)).toBe(false)
  })

  test("#given a caller that opted the plugin in #when a case sandbox is prepared #then the opt-out still wins", () => {
    const run = harnessRun()
    run.env.DO_NOT_TRACK = "0"
    run.env.OMO_DISABLE_TELEMETRY = "0"

    prepareCaseSandbox(run, {})

    expect(pluginTelemetryOn(run.env)).toBe(false)
  })

  test("#given a caller that is itself an omo session #when a case sandbox is prepared #then the child does not use that session's install", () => {
    const run = harnessRun()
    Object.assign(run.env, { OMO_PACKAGE_DIR: "/opt/omo", SENPI_PACKAGE_DIR: "/opt/omo", OMO_BIN: "/opt/omo/omo" })

    prepareCaseSandbox(run, {})

    expect(Object.values(run.env).filter((value) => value?.startsWith("/opt/omo"))).toEqual([])
  })

  test("#given a prepared case sandbox #when the CLI child reads its MCP config #then no plugin MCP server is switched off", () => {
    const run = harnessRun()

    prepareCaseSandbox(run, {})

    const mcpConfig = join(run.box.agentDir, "mcp.json")
    const servers = existsSync(mcpConfig) ? (JSON.parse(readFileSync(mcpConfig, "utf8")).mcpServers ?? {}) : {}
    expect(Object.entries(servers).filter(([, server]) => server.enabled === false)).toEqual([])
  })
})
