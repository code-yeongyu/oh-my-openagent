// given / when / then
import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { runCli } from "../src/cli/main.ts"
import { computeDefaultDoctorDeps, DEFAULT_DOCTOR_DEPS, EXPECTED_STAGED_SKILL_COUNT, runDoctor } from "../src/features/lifecycle.ts"
import {
  createFallbackFeature,
  createHostModelSwitcher,
  createV2ModelSwitcher,
  MODEL_SWITCHER_KEY,
  type SwitchModelInput,
} from "../src/features/fallback-isolation.ts"
import { server, setup } from "../src/index.ts"
import type { FeatureContext, Registration } from "../src/kernel/micro-feature.ts"
import { createFakeHost } from "../src/testing/fake-host.ts"

const createdTmpRoots: string[] = []

function tmpRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "omo-doctor-real-"))
  createdTmpRoots.push(root)
  return root
}

afterEach(() => {
  for (const root of createdTmpRoots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function stageSkills(root: string, count: number): void {
  for (let i = 0; i < count; i++) {
    const dir = join(root, "assets", "skills", `skill-${i}`)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, "SKILL.md"), "# staged skill\n")
  }
}

function makeCtx<C>(config: C, services: Map<string, unknown>, logs: string[]): FeatureContext<C> {
  return {
    log: (msg: string) => { logs.push(msg) },
    location: { directory: "/tmp/project", worktree: "/tmp/project" },
    options: {},
    config,
    client: createFakeHost(),
    storage: { async get() { return undefined }, async set() {}, async delete() {} },
    paths: { agentDir: "/tmp/agent", dataDir: "/tmp/data", projectDir: "/tmp/project" },
    injector: { async inject() { return { status: "dispatched" as const } }, async isActive() { return false } },
    services,
    deferStartupWork: () => {},
  }
}

type EventHandler = (input: unknown) => Promise<unknown>

function eventHandlerOf(reg: Registration): EventHandler {
  const handler = reg.hooks?.find((h) => h.slot === "event")?.handler
  if (!handler) throw new Error("missing event hook")
  return handler as unknown as EventHandler
}

const ERROR_EVENT = {
  event: {
    type: "session.error",
    sessionID: "ses-real-1",
    properties: { providerID: "anthropic", modelID: "model-a" },
  },
}

describe("computeDefaultDoctorDeps real probes", () => {
  test("#given a tmp root with no assets #when computeDefaultDoctorDeps runs #then skillsStaged is honestly false", () => {
    // given
    const root = tmpRoot()
    // when
    const deps = computeDefaultDoctorDeps({
      root,
      homeDir: root,
      env: { OMO_CODING_AGENT_DIR: join(root, "agent") },
    })
    // then
    expect(deps.skillsStaged).toBe(false)
    expect(deps.engineAvailable).toBe(false)
    expect(runDoctor(deps).checks.find((c) => c.id === "skills-staged")?.status).toBe("fail")
  })

  test("#given only a partial skills staging #when computeDefaultDoctorDeps runs #then skillsStaged is false (count, not dir existence)", () => {
    // given
    const root = tmpRoot()
    stageSkills(root, 2)
    // when
    const deps = computeDefaultDoctorDeps({ packageRoot: root, homeDir: root })
    // then
    expect(deps.skillsStaged).toBe(false)
  })

  test("#given EXPECTED_STAGED_SKILL_COUNT staged SKILL.md files #when computeDefaultDoctorDeps runs #then skillsStaged is true", () => {
    // given
    const root = tmpRoot()
    stageSkills(root, EXPECTED_STAGED_SKILL_COUNT)
    // when
    const deps = computeDefaultDoctorDeps({ root, homeDir: root })
    // then
    expect(deps.skillsStaged).toBe(true)
  })

  test("#given the real package root #when computeDefaultDoctorDeps runs #then the shipped staged skills are seen staged", () => {
    // given
    const packageRoot = join(import.meta.dir, "..")
    // when
    const deps = computeDefaultDoctorDeps({ packageRoot })
    // then
    expect(deps.skillsStaged).toBe(true)
    expect(DEFAULT_DOCTOR_DEPS.skillsStaged).toBe(true)
  })

  test("#given an existing engine candidate file #when computeDefaultDoctorDeps runs #then engineAvailable is true; missing candidate is false", () => {
    // given
    const root = tmpRoot()
    const enginePath = join(root, "omo-computer-engine")
    writeFileSync(enginePath, "")
    const env = { OMO_CODING_AGENT_DIR: join(root, "agent") }
    // when / then
    expect(computeDefaultDoctorDeps({ homeDir: root, env, candidatePaths: [enginePath] }).engineAvailable).toBe(true)
    expect(computeDefaultDoctorDeps({ homeDir: root, env, candidatePaths: [join(root, "missing")] }).engineAvailable).toBe(false)
  })

  test("#given durable config variants in a tmp home #when computeDefaultDoctorDeps runs #then configValid follows the real parse", () => {
    // given
    const root = tmpRoot()
    const globalDir = join(root, ".config", "opencode")
    mkdirSync(globalDir, { recursive: true })
    const probeEnv = { HOME: root }
    // when / then: missing config defaults valid with a note
    const missing = computeDefaultDoctorDeps({ homeDir: root, configPath: join(globalDir, "absent.jsonc") })
    expect(missing.configValid).toBe(true)
    expect(missing.configNote).toContain("no durable config")
    // when / then: valid JSONC with comments and a trailing comma parses and is the source
    writeFileSync(join(globalDir, "opencode.json"), '{\n  // a comment\n  "opencode": { "telemetry": { "enabled": false, }, },\n}\n')
    const valid = computeDefaultDoctorDeps({ homeDir: root, env: probeEnv, cwd: root })
    expect(valid.configValid).toBe(true)
    expect(valid.configSource).toBe(join(globalDir, "opencode.json"))
    // when / then: broken JSONC is invalid
    writeFileSync(join(globalDir, "opencode.json"), "{oops")
    expect(computeDefaultDoctorDeps({ homeDir: root, env: probeEnv, cwd: root }).configValid).toBe(false)
  })

  test("#given CLI doctor with no injected deps but tmp roots #when runCli runs #then it fails honestly instead of fake-passing", () => {
    // given
    const root = tmpRoot()
    // when
    const result = runCli(["doctor"], {
      homeDir: root,
      doctorPackageRoot: root,
      env: { OMO_CODING_AGENT_DIR: join(root, "agent") },
    })
    // then
    expect(result.code).toBe(1)
    const out = result.lines.join("\n")
    expect(out).toContain("skills-staged: fail")
    expect(out).toContain("engine-probe: fail")
    expect(out).toContain("config-valid: pass")
  })

  test("#given fully injected doctor deps #when runCli runs doctor #then injection still wins and passes", () => {
    // given / when
    const result = runCli(["doctor"], {
      doctorDeps: { censusNames: [], skillsStaged: true, engineAvailable: true, configValid: true, credentialStoreAvailable: true },
    })
    // then
    expect(result.code).toBe(0)
    expect(result.lines.join("\n")).toContain("config-valid: pass")
  })
})

describe("fallback model-switcher real registration", () => {
  test("#given a raw switchModel service #when a session.error event fires #then the switcher is called with sessionID and model", async () => {
    // given
    const calls: SwitchModelInput[] = []
    const services = new Map<string, unknown>([
      [MODEL_SWITCHER_KEY, { switchModel: async (input: SwitchModelInput) => { calls.push(input) } }],
    ])
    const reg = await createFallbackFeature().init(
      makeCtx({ chains: { anthropic: ["model-a", "model-b"] } }, services, []),
    )
    // when
    await eventHandlerOf(reg)(ERROR_EVENT)
    // then
    expect(calls).toEqual([
      { providerID: "anthropic", fromModelID: "model-a", toModelID: "model-b", sessionID: "ses-real-1" },
    ])
    expect(services.get("fallback.switches")).toHaveLength(1)
  })

  test("#given a switcher via feature deps #when a session.error event fires #then deps.switchModel receives sessionID and model", async () => {
    // given
    const calls: SwitchModelInput[] = []
    const feature = createFallbackFeature({ switchModel: async (input: SwitchModelInput) => { calls.push(input) } })
    const reg = await feature.init(makeCtx({ chains: { anthropic: ["model-a", "model-b"] } }, new Map(), []))
    // when
    await eventHandlerOf(reg)(ERROR_EVENT)
    // then
    expect(calls[0]?.sessionID).toBe("ses-real-1")
    expect(calls[0]?.toModelID).toBe("model-b")
  })

  test("#given the V1 host switcher over a fake client session.update #when a session.error fires #then update is keyed by sessionID with the model ref", async () => {
    // given
    const updates: unknown[] = []
    const client = {
      session: {
        update: async (input: unknown) => { updates.push(input); return {} },
      },
    }
    const services = new Map<string, unknown>([[MODEL_SWITCHER_KEY, createHostModelSwitcher(client)]])
    const reg = await createFallbackFeature().init(
      makeCtx({ chains: { anthropic: ["model-a", "model-b"] } }, services, []),
    )
    // when
    await eventHandlerOf(reg)(ERROR_EVENT)
    // then
    expect(updates).toEqual([
      { path: { id: "ses-real-1" }, body: { model: { providerID: "anthropic", id: "model-b" } } },
    ])
  })

  test("#given a host client with no model port #when a session.error fires #then the switch is recorded but logged as failed, never fake success", async () => {
    // given
    const logs: string[] = []
    const services = new Map<string, unknown>([[MODEL_SWITCHER_KEY, createHostModelSwitcher({ session: {} })]])
    const reg = await createFallbackFeature().init(
      makeCtx({ chains: { anthropic: ["model-a", "model-b"] } }, services, logs),
    )
    // when
    await eventHandlerOf(reg)(ERROR_EVENT)
    // then
    expect(services.get("fallback.switches")).toHaveLength(1)
    expect(logs.join("\n")).toContain("[fallback] model switch failed")
  })

  test("#given no switcher registered anywhere #when a session.error fires #then the undelivered switch is logged", async () => {
    // given
    const logs: string[] = []
    const services = new Map<string, unknown>()
    const reg = await createFallbackFeature().init(
      makeCtx({ chains: { anthropic: ["model-a", "model-b"] } }, services, logs),
    )
    // when
    await eventHandlerOf(reg)(ERROR_EVENT)
    // then
    expect(logs.join("\n")).toContain("model switch not delivered")
  })

  test("#given the V2 switcher over a fake ctx.session.switchModel #when switchModel runs #then it receives sessionID and the typed model ref", async () => {
    // given
    const calls: unknown[] = []
    const switcher = createV2ModelSwitcher({
      switchModel: async (input: unknown) => { calls.push(input); return {} },
    })
    // when
    await switcher.switchModel({
      sessionID: "ses-v2-1",
      providerID: "anthropic",
      fromModelID: "model-a",
      toModelID: "model-b",
    })
    // then (SessionSwitchModelInput {sessionID, model:{id,providerID}})
    expect(calls).toEqual([{ sessionID: "ses-v2-1", model: { providerID: "anthropic", id: "model-b" } }])
  })

  test("#given the V2 switcher with no session #when switchModel runs #then it throws honestly instead of fake-passing", async () => {
    // given
    const switcher = createV2ModelSwitcher(undefined)
    // when / then
    await expect(
      switcher.switchModel({ sessionID: "ses-v2-1", providerID: "p", fromModelID: "a", toModelID: "b" }),
    ).rejects.toThrow("no V2 session port")
  })

  test("#given server() composition with a fake host #when it loads #then hooks compose (switcher registration breaks nothing)", async () => {
    // given
    const directory = tmpRoot()
    const client = createFakeHost()
    // when
    const hooks = await server({
      client: client as never,
      directory,
      worktree: directory,
    })
    // then
    expect(typeof hooks.event).toBe("function")
    expect(hooks.tool?.["doctor"]).toBeDefined()
    expect(existsSync(join(directory, ".omo"))).toBe(false)
  })

  test("#given setup() with a fake V2 ctx carrying session.switchModel #when setup runs #then it composes and registers tools without breaking", async () => {
    // given
    const toolNames: string[] = []
    const ctx = {
      location: { directory: tmpRoot() },
      options: {},
      session: {
        prompt: async () => ({}),
        switchModel: async () => ({}),
      },
      tool: {
        async transform(cb: (editor: never) => void) {
          cb({
            namespace() {},
            add(t: { name: string }) { toolNames.push(t.name) },
          } as never)
          return { dispose() {} }
        },
      },
    }
    // when
    const cleanup = await setup(ctx as never)
    // then
    expect(toolNames).toContain("doctor")
    await cleanup()
  })
})
