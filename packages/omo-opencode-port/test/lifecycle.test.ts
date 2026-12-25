import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { runCli } from "../src/cli/main.ts"
import { loadDurableConfig } from "../src/kernel/config.ts"
import { CHECKS, computeDefaultDoctorDeps, createLifecycleFeature, DOCTOR_BINARY_NAMES, MESSENGER_TOKEN_ENV_NAMES, messengerTokenRefStatuses, probeDoctorBinaries, runDoctor, setupPlan, updatePlan, type DoctorDeps, type DoctorReport } from "../src/features/lifecycle.ts"
import type { FeatureContext } from "../src/kernel/micro-feature.ts"
import { createFakeHost } from "../src/testing/fake-host.ts"

const passingDeps: DoctorDeps = { censusNames: ["doctor", "grep"], skillsStaged: true, engineAvailable: true, configValid: true, credentialStoreAvailable: true }

function checkById(report: DoctorReport, id: string): DoctorReport["checks"][number] {
  const found = report.checks.find((check) => check.id === id)
  if (!found) throw new Error(`missing doctor check: ${id}`)
  return found
}

function makeContext(services: Map<string, unknown>): FeatureContext {
  return {
    log: () => {},
    location: { directory: "/tmp/project", worktree: "/tmp/project" },
    options: {},
    config: {},
    client: createFakeHost(),
    storage: { async get() { return undefined }, async set() {}, async delete() {} },
    paths: { agentDir: "/tmp/agent", dataDir: "/tmp/agent/opencode-port", projectDir: "/tmp/project" },
    injector: { async inject() { return { status: "dispatched" } }, async isActive() { return false } },
    services,
    deferStartupWork: () => {},
  }
}

type ToolExecute = (args: Record<string, unknown>, ctx: { sessionID: string }) => Promise<unknown>

function toolExecute(tools: Record<string, unknown> | undefined, name: string): ToolExecute {
  const tool = tools?.[name]
  if (typeof tool !== "object" || tool === null || !("execute" in tool)) throw new Error(`missing tool: ${name}`)
  const execute = (tool as { execute: unknown }).execute
  if (typeof execute !== "function") throw new Error(`tool has no execute: ${name}`)
  return execute as ToolExecute
}

describe("lifecycle doctor", () => {
  it("#given passing deps #when runDoctor runs #then every check passes and ok is true", () => {
    const report = runDoctor(passingDeps)
    expect(report.checks.map((c) => c.id)).toEqual(CHECKS.map((c) => c.id))
    expect(report.checks.every((c) => c.status === "pass")).toBe(true)
    expect(report.ok).toBe(true)
  })

  it("#given invalid config and a missing engine #when runDoctor runs #then config-valid and engine-probe fail by id", () => {
    const report = runDoctor({ ...passingDeps, configValid: false, engineAvailable: false })
    expect(checkById(report, "config-valid").status).toBe("fail")
    expect(checkById(report, "engine-probe").status).toBe("fail")
    expect(report.ok).toBe(false)
  })

  it("#given no credential store #when runDoctor runs #then credential-store warns without failing ok", () => {
    const report = runDoctor({ ...passingDeps, credentialStoreAvailable: false })
    expect(checkById(report, "credential-store").status).toBe("warn")
    expect(report.ok).toBe(true)
  })

  it("#given a census containing a legacy excluded name #when runDoctor runs #then exclusions-absent fails", () => {
    const report = runDoctor({ ...passingDeps, censusNames: ["grep", "omo_browser_bridge_search"] })
    expect(checkById(report, "exclusions-absent").status).toBe("fail")
    expect(checkById(report, "exclusions-absent").detail).toContain("omo_browser_bridge_search")
    expect(report.ok).toBe(false)
  })
})

describe("lifecycle setupPlan and updatePlan", () => {
  it("#given all sources selected #when setupPlan runs #then stages are ordered and none skip", () => {
    const plan = setupPlan({ sources: { accounts: true, models: true, skills: true, mcp: true } })
    expect(plan.stages.map((s) => s.id)).toEqual(["detect", "credentials", "assets", "providers", "model-choices"])
    expect(plan.stages.every((s) => !s.skip)).toBe(true)
  })

  it("#given no sources selected #when setupPlan runs #then detect runs, others skip, OAuth never imported", () => {
    const plan = setupPlan({ sources: { accounts: false, models: false, skills: false, mcp: false } })
    expect(plan.stages.map((s) => s.id)).toEqual(["detect", "credentials", "assets", "providers", "model-choices"])
    expect(plan.stages.find((s) => s.id === "detect")?.skip).toBe(false)
    expect(plan.stages.filter((s) => s.id !== "detect").every((s) => s.skip)).toBe(true)
    expect(plan.notes.join("\n")).toContain("OAuth")
    expect(plan.notes.join("\n")).toContain("never imported")
  })

  it("#given equal or newer versions #when updatePlan runs #then current vs update-available", () => {
    expect(updatePlan("1.2.3", "1.2.3").action).toBe("current")
    expect(updatePlan("1.2.3", "v1.2.3").action).toBe("current")
    const available = updatePlan("1.2.3", "1.3.0")
    expect(available.action).toBe("update-available")
    expect(available.print).toContain("1.3.0")
    expect(updatePlan("1.2.3", null).action).toBe("unknown")
  })
})

describe("lifecycle feature factory", () => {
  it("#given doctor deps in services #when doctor tool runs #then it reports the service-backed failure", async () => {
    const feature = createLifecycleFeature()
    expect(feature.name).toBe("lifecycle")
    expect(feature.claims?.tools).toEqual(["doctor", "setup_plan", "update_status"])
    const services = new Map<string, unknown>([["lifecycle", { ...passingDeps, configValid: false }]])
    const registration = await feature.init(makeContext(services))
    expect(Object.keys(registration.tools ?? {}).sort()).toEqual(["doctor", "setup_plan", "update_status"])
    const report = (await toolExecute(registration.tools, "doctor")({}, { sessionID: "s1" })) as DoctorReport
    expect(checkById(report, "config-valid").status).toBe("fail")
    expect(report.ok).toBe(false)
  })
})

describe("lifecycle companion CLI", () => {
  it("#given sync without a TTY #when runCli runs sync #then it refuses phrase ceremonies", () => {
    for (const sub of ["enable", "approve", "recover", "ownership", "status"]) {
      const result = runCli(["sync", sub], { isTTY: false })
      expect(result.code).toBe(1)
      expect(result.lines.join("\n")).toContain("TTY required; phrase ceremonies never run in tools")
    }
  })

  it("#given doctor deps injected #when runCli runs doctor #then exit 0 on pass, 1 on fail", () => {
    const passing = runCli(["doctor"], { doctorDeps: passingDeps })
    expect(passing.code).toBe(0)
    expect(passing.lines.join("\n")).toContain("config-valid: pass")
    const failing = runCli(["doctor"], { doctorDeps: { ...passingDeps, engineAvailable: false } })
    expect(failing.code).toBe(1)
    expect(failing.lines.join("\n")).toContain("engine-probe: fail")
  })

  it("#given doctor deps injected #when runCli runs doctor --json #then output parses as report", () => {
    const result = runCli(["doctor", "--json"], { doctorDeps: passingDeps })
    const parsed = JSON.parse(result.lines.join("\n")) as DoctorReport
    expect(result.code).toBe(0)
    expect(parsed.ok).toBe(true)
    // 5 core checks plus 4 binary probes, terminal-runtime, and messenger-token-refs from the real default deps.
    expect(parsed.checks).toHaveLength(11)
  })

  it("#given no TTY #when runCli runs setup --dry-run #then plan prints; without dry-run it refuses", () => {
    const dry = runCli(["setup", "--dry-run"], { isTTY: false })
    expect(dry.code).toBe(0)
    expect(dry.lines.join("\n")).toContain("detect: run")
    const live = runCli(["setup"], { isTTY: false })
    expect(live.code).toBe(1)
    expect(live.lines.join("\n")).toContain("TTY required")
  })

  it("#given a newer latest version #when runCli runs update --apply #then print-only with cache note", () => {
    const result = runCli(["update", "--apply"], { currentVersion: "1.0.0", latestVersion: "1.1.0" })
    expect(result.code).toBe(0)
    expect(result.lines.join("\n")).toContain("print-only")
    expect(result.lines.join("\n")).toContain("cache note")
  })

  it("#given account/thread commands #when runCli runs them #then stubs print", () => {
    const account = runCli(["account", "status"], {})
    expect(account.lines.join("\n")).toContain("signed-in: false")
    expect(runCli(["thread", "list"], {}).lines).toEqual(["upstream sessions via opencode session list"])
  })
})

describe("lifecycle doctor binary probes", () => {
  const allPresentPaths: Record<string, string> = {
    hc: "/fake/bin/hc",
    herdr: "/fake/bin/herdr",
    "doriface-host": "/fake/bin/doriface-host",
    gh: "/fake/bin/gh",
  }
  const allVersions: Record<string, string> = {
    hc: "hc 0.1.23",
    herdr: "herdr 2.0.0",
    "doriface-host": "doriface-host 1.4.0",
    gh: "gh version 2.61.0",
  }

  function fakeWhich(paths: Record<string, string>): (name: string) => string | null {
    return (name) => paths[name] ?? null
  }

  function fakeVersion(versions: Record<string, string>): (name: string) => string | null {
    return (name) => versions[name] ?? null
  }

  function probedDeps(overrides: Partial<DoctorDeps>): DoctorDeps {
    return { ...passingDeps, env: {}, ...overrides }
  }

  it("#given fake probes reporting every binary present with versions #when runDoctor runs #then each binary check passes with its version and herdr is the selected runtime", () => {
    const report = runDoctor(probedDeps({ which: fakeWhich(allPresentPaths), binaryVersion: fakeVersion(allVersions) }))
    for (const name of DOCTOR_BINARY_NAMES) {
      expect(checkById(report, `binary-${name}`).status).toBe("pass")
    }
    expect(checkById(report, "binary-hc").detail).toContain("0.1.23")
    expect(checkById(report, "binary-doriface-host").detail).toContain("1.4.0")
    expect(checkById(report, "binary-gh").detail).toContain("2.61.0")
    expect(checkById(report, "terminal-runtime").status).toBe("pass")
    expect(checkById(report, "terminal-runtime").detail).toContain("herdr selected")
    expect(report.ok).toBe(true)
  })

  it("#given fake probes reporting every binary absent #when runDoctor runs #then each binary check warns, the runtime warns none, and ok stays true", () => {
    const report = runDoctor(probedDeps({ which: fakeWhich({}), binaryVersion: fakeVersion({}) }))
    for (const name of DOCTOR_BINARY_NAMES) {
      const check = checkById(report, `binary-${name}`)
      expect(check.status).toBe("warn")
      expect(check.detail).toContain(name)
    }
    expect(checkById(report, "terminal-runtime").status).toBe("warn")
    expect(checkById(report, "terminal-runtime").detail).toContain("none selected")
    expect(report.ok).toBe(true)
  })

  it("#given only hc and gh present #when runDoctor runs #then hc and gh pass, herdr and doriface-host warn, and hc is the selected runtime", () => {
    const report = runDoctor(probedDeps({
      which: fakeWhich({ hc: "/fake/bin/hc", gh: "/fake/bin/gh" }),
      binaryVersion: fakeVersion(allVersions),
    }))
    expect(checkById(report, "binary-hc").status).toBe("pass")
    expect(checkById(report, "binary-gh").status).toBe("pass")
    expect(checkById(report, "binary-herdr").status).toBe("warn")
    expect(checkById(report, "binary-doriface-host").status).toBe("warn")
    expect(checkById(report, "terminal-runtime").detail).toContain("hc selected")
    expect(report.ok).toBe(true)
  })

  it("#given a present binary whose version probe throws #when runDoctor runs #then the check passes with version unknown instead of crashing", () => {
    const report = runDoctor(probedDeps({
      which: fakeWhich({ hc: "/fake/bin/hc" }),
      binaryVersion: () => {
        throw new Error("version probe boom")
      },
    }))
    const hc = checkById(report, "binary-hc")
    expect(hc.status).toBe("pass")
    expect(hc.detail).toContain("version unknown")
    expect(report.ok).toBe(true)
  })

  it("#given a which probe that throws #when runDoctor runs #then binaries warn and doctor still returns a report", () => {
    const report = runDoctor(probedDeps({
      which: () => {
        throw new Error("which boom")
      },
      binaryVersion: fakeVersion(allVersions),
    }))
    expect(checkById(report, "binary-hc").status).toBe("warn")
    expect(checkById(report, "terminal-runtime").status).toBe("warn")
    expect(report.ok).toBe(true)
  })

  it("#given fake which and version fns #when probeDoctorBinaries runs #then results carry name, present, path, and sanitized version", () => {
    const probes = probeDoctorBinaries(fakeWhich({ gh: "/fake/bin/gh" }), fakeVersion({ gh: "gh version 2.61.0 (2024)" }))
    expect(probes.map((probe) => probe.name)).toEqual([...DOCTOR_BINARY_NAMES])
    expect(probes.find((probe) => probe.name === "gh")).toEqual({ name: "gh", present: true, path: "/fake/bin/gh", version: "2.61.0" })
    expect(probes.find((probe) => probe.name === "hc")).toEqual({ name: "hc", present: false })
  })

  it("#given fake absent probes #when runCli runs doctor #then warn lines render and exit stays 0", () => {
    const result = runCli(["doctor"], {
      doctorDeps: { ...passingDeps, which: () => null, binaryVersion: () => null, env: {} },
    })
    expect(result.code).toBe(0)
    const out = result.lines.join("\n")
    expect(out).toContain("binary-hc: warn")
    expect(out).toContain("binary-doriface-host: warn")
    expect(out).toContain("terminal-runtime: warn")
    expect(out).toContain("messenger-token-refs: warn")
  })
})

describe("lifecycle doctor messenger token refs", () => {
  it("#given a telegram token file env var set to a secret value #when runDoctor runs #then the check reports configured booleans by env name and never the value", () => {
    const secret = "super-secret-token-value-do-not-print"
    const report = runDoctor({ ...passingDeps, env: { DORI_TELEGRAM_TOKEN_FILE: secret } })
    const check = checkById(report, "messenger-token-refs")
    expect(check.status).toBe("pass")
    expect(check.detail).toContain("DORI_TELEGRAM_TOKEN_FILE configured")
    expect(check.detail).toContain("DORI_SLACK_TOKEN_FILE not configured")
    expect(check.detail).toContain("DORI_DISCORD_TOKEN_FILE not configured")
    expect(JSON.stringify(report)).not.toContain(secret)
    expect(report.ok).toBe(true)
  })

  it("#given no messenger token env vars #when runDoctor runs #then messenger-token-refs warns by name and ok stays true", () => {
    const report = runDoctor({ ...passingDeps, env: {} })
    const check = checkById(report, "messenger-token-refs")
    expect(check.status).toBe("warn")
    for (const name of MESSENGER_TOKEN_ENV_NAMES) {
      expect(check.detail).toContain(`${name} not configured`)
    }
    expect(report.ok).toBe(true)
  })

  it("#given a blank telegram token file env var #when messengerTokenRefStatuses runs #then it reports not configured for every ref", () => {
    expect(messengerTokenRefStatuses({ DORI_TELEGRAM_TOKEN_FILE: "  " })).toEqual([
      { name: "DORI_TELEGRAM_TOKEN_FILE", configured: false },
      { name: "DORI_SLACK_TOKEN_FILE", configured: false },
      { name: "DORI_DISCORD_TOKEN_FILE", configured: false },
    ])
  })
})

describe("lifecycle computeDefaultDoctorDeps probe wiring", () => {
  it("#given fake which, version, and env options #when computeDefaultDoctorDeps runs #then the returned deps drive the probe checks without real binaries", () => {
    const deps = computeDefaultDoctorDeps({
      env: { DORI_SLACK_TOKEN_FILE: "/fake/slack-token" },
      which: (name) => (name === "herdr" ? "/fake/bin/herdr" : null),
      binaryVersion: (name) => (name === "herdr" ? "herdr 3.1.4" : null),
    })
    const report = runDoctor({ ...passingDeps, which: deps.which, binaryVersion: deps.binaryVersion, env: deps.env })
    expect(checkById(report, "binary-herdr").status).toBe("pass")
    expect(checkById(report, "binary-herdr").detail).toContain("3.1.4")
    expect(checkById(report, "binary-hc").status).toBe("warn")
    expect(checkById(report, "terminal-runtime").detail).toContain("herdr selected")
    expect(checkById(report, "messenger-token-refs").detail).toContain("DORI_SLACK_TOKEN_FILE configured")
    expect(JSON.stringify(report)).not.toContain("/fake/slack-token")
  })
})

describe("lifecycle durable config source reporting", () => {
  let sandboxHome = ""
  let projectDir = ""

  beforeEach(() => {
    sandboxHome = mkdtempSync(join(tmpdir(), "omo-port-lifecycle-home-"))
    projectDir = join(sandboxHome, "project")
    mkdirSync(projectDir, { recursive: true })
  })

  afterEach(() => {
    rmSync(sandboxHome, { recursive: true, force: true })
  })

  function sandboxEnv(): NodeJS.ProcessEnv {
    return { HOME: sandboxHome }
  }

  function writeJson(path: string, value: unknown): string {
    mkdirSync(join(path, ".."), { recursive: true })
    writeFileSync(path, `${JSON.stringify(value)}\n`, "utf8")
    return path
  }

  function probeDoctor() {
    const deps = computeDefaultDoctorDeps({ homeDir: sandboxHome, env: sandboxEnv(), cwd: projectDir })
    return { deps, report: runDoctor(deps) }
  }

  it("#given only a global opencode config with an opencode block #when the doctor probe runs #then the source names the opencode file", () => {
    // given
    const globalPath = writeJson(join(sandboxHome, ".config", "opencode", "opencode.json"), {
      opencode: { "dori-messenger": { enabled: true } },
    })

    // when
    const { deps, report } = probeDoctor()

    // then
    expect(deps.configValid).toBe(true)
    expect(deps.configSource).toBe(globalPath)
    const check = checkById(report, "config-valid")
    expect(check.status).toBe("pass")
    expect(check.detail).toContain(globalPath)
  })

  it("#given only an omo user config #when the doctor probe runs #then there is no opencode source and defaults apply", () => {
    // given
    writeJson(join(sandboxHome, ".omo", "omo.jsonc"), { telemetry: { enabled: false } })

    // when
    const { deps, report } = probeDoctor()

    // then
    expect(deps.configValid).toBe(true)
    expect(deps.configSource).toBeUndefined()
    expect(checkById(report, "config-valid").detail).toContain("no durable config found")
  })

  it("#given a project opencode config and a global one #when the doctor probe runs #then the project file is the source", () => {
    // given
    writeJson(join(sandboxHome, ".config", "opencode", "opencode.json"), { opencode: { fallback: { chains: { "*": ["global/model"] } } } })
    const projectPath = writeJson(join(projectDir, "opencode.json"), { opencode: { fallback: { chains: { "*": ["project/model"] } } } })

    // when
    const { deps } = probeDoctor()

    // then
    expect(deps.configSource).toBe(projectPath)
  })

  it("#given port sections at the top level of a global opencode config #when the doctor probe runs #then the detail hints to move them under the opencode block", () => {
    // given
    const globalPath = writeJson(join(sandboxHome, ".config", "opencode", "opencode.json"), {
      "dori-messenger": { enabled: true },
      teams: { enabled: true },
    })

    // when
    const { deps, report } = probeDoctor()

    // then
    expect(deps.configValid).toBe(true)
    expect(deps.configSource).toBe(globalPath)
    expect(checkById(report, "config-valid").detail).toContain('move port sections under the "opencode" block')
  })

  it("#given opencode content env with an opencode block #when the doctor probe runs #then the content env is the source", () => {
    // given
    writeJson(join(sandboxHome, ".config", "opencode", "opencode.json"), { opencode: { fallback: { chains: { "*": ["global/model"] } } } })

    // when
    const deps = computeDefaultDoctorDeps({
      homeDir: sandboxHome,
      env: { HOME: sandboxHome, OPENCODE_CONFIG_CONTENT: JSON.stringify({ opencode: { monitor: { enabled: true } } }) },
      cwd: projectDir,
    })

    // then
    expect(deps.configSource).toBe("OPENCODE_CONFIG_CONTENT")
  })

  it("#given only a global opencode messenger section in a sandbox HOME #when loadDurableConfig runs #then the durable opencode block carries the messenger section", async () => {
    // given
    writeJson(join(sandboxHome, ".config", "opencode", "opencode.json"), {
      opencode: {
        "dori-messenger": {
          enabled: true,
          platforms: { telegram: { ownerIds: ["42"], channels: ["42"] } },
        },
      },
    })

    // when
    const durable = await loadDurableConfig({ cwd: projectDir, home: sandboxHome, env: sandboxEnv() })

    // then the shape resolveMessengerDaemonConfig reads from the durable
    // opencode block is present without any omo config file existing.
    const block = durable["opencode"] as Record<string, unknown> | undefined
    const section = block?.["dori-messenger"] as Record<string, unknown> | undefined
    expect(section?.["enabled"]).toBe(true)
    const platforms = section?.["platforms"] as Record<string, unknown> | undefined
    const telegram = platforms?.["telegram"] as Record<string, unknown> | undefined
    expect(telegram?.["ownerIds"]).toEqual(["42"])
    expect(existsSync(join(sandboxHome, ".omo", "omo.jsonc"))).toBe(false)
    expect(existsSync(join(sandboxHome, ".omo", "omo.json"))).toBe(false)
  })
})
