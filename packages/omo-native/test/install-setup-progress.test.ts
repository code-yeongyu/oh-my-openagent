import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { REAL_SETUP_FS } from "../bin/lib/setup-fs.js"
import { setup, thrownBy } from "../bin/lib/install-setup-calls.js"
import { applySetupStages, setupApplyFault } from "../bin/lib/setup-stream.js"

const homes: string[] = []
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
})

function setupFixture() {
  const home = mkdtempSync(join(tmpdir(), "setup-progress-"))
  homes.push(home)
  const env = {
    HOME: home,
    SENPI_CODING_AGENT_DIR: join(home, "agent"),
    XDG_CONFIG_HOME: join(home, "config"),
    XDG_DATA_HOME: join(home, "data"),
    XDG_CACHE_HOME: join(home, "cache"),
  }
  const source = join(env.XDG_DATA_HOME, "opencode")
  mkdirSync(source, { recursive: true })
  writeFileSync(join(source, "auth.json"), JSON.stringify({ google: { type: "api", key: crypto.randomUUID() } }))
  const skill = join(env.XDG_CONFIG_HOME, "opencode", "skills", "example")
  mkdirSync(skill, { recursive: true })
  writeFileSync(join(skill, "SKILL.md"), "---\nname: example\ndescription: example\n---\nbody\n")
  return { home, env }
}

async function twoStagePlan() {
  const ports = setupFixture()
  const planned = await setup.plan({}, ports)
  if (planned.kind !== "ok") throw new Error("fixture plan failed")
  return { plan: planned.value, ports, target: join(ports.env.SENPI_CODING_AGENT_DIR, "auth.json") }
}

async function directApplyError(message: string) {
  const shared = new Error(message)
  await expect(
    applySetupStages({ credentials: { pending: 1 } }, () => {
      throw shared
    }),
  ).rejects.toBe(shared)
  return shared
}

function expectFault(
  answer: Awaited<ReturnType<typeof setup.apply>>,
  reason: unknown,
  stage: "credentials" | "assets",
) {
  if (answer.kind !== "error") throw new Error("expected a failed apply")
  expect(thrownBy(answer)).toBe(reason)
  expect(answer.error.code).toBe("internal_error")
  expect(answer.error.details).toEqual({
    cause: reason instanceof Error ? reason.message : String(reason),
    applied_stages: stage === "credentials" ? [] : ["credentials"],
    failed_stage: stage,
  })
}

describe("install.setup.apply progress", () => {
  test("#given a reused error #when a second apply fails later #then it reports only its own completed stages", async () => {
    const shared = Object.freeze(new Error("decision unavailable"))
    for (const stage of ["credentials", "assets"] as const) {
      const { plan, ports, target } = await twoStagePlan()
      const answer = await setup.apply(
        {
          plan,
          consent: "each",
          decide: ({ id }) => {
            if (id === stage) throw shared
            return "apply"
          },
        },
        ports,
      )
      expect(existsSync(target)).toBe(stage === "assets")
      expectFault(answer, shared, stage)
    }
  })

  test("#given two pending decisions #when one rejection ends both #then their results keep different progress", async () => {
    const [first, second] = await Promise.all([twoStagePlan(), twoStagePlan()])
    const gate = Promise.withResolvers<never>()
    const shared = new Error("decisions failed together")
    const early = setup.apply({ plan: first.plan, consent: "each", decide: () => gate.promise }, first.ports)
    const late = setup.apply(
      {
        plan: second.plan,
        consent: "each",
        decide: ({ id }) => {
          if (id === "credentials") return "apply"
          gate.reject(shared)
          return gate.promise
        },
      },
      second.ports,
    )
    const [firstAnswer, secondAnswer] = await Promise.all([early, late])
    expectFault(firstAnswer, shared, "credentials")
    expectFault(secondAnswer, shared, "assets")
    expect(existsSync(first.target)).toBe(false)
    expect(existsSync(second.target)).toBe(true)
  })

  test("#given a primitive rejection #when assets fail #then the earlier write and original cause survive", async () => {
    const { plan, ports, target } = await twoStagePlan()
    const answer = await setup.apply(
      { plan, consent: "each", decide: ({ id }) => (id === "credentials" ? "apply" : Promise.reject("unavailable")) },
      ports,
    )
    expect(existsSync(target)).toBe(true)
    expectFault(answer, "unavailable", "assets")
  })

  test("#given consent for all #when two file operations throw the same error #then only earlier writes count", async () => {
    const shared = new Error("write refused")
    const reject = () => {
      throw shared
    }
    for (const stage of ["credentials", "assets"] as const) {
      const { plan, ports, target } = await twoStagePlan()
      const fs = { ...REAL_SETUP_FS, ...(stage === "credentials" ? { rename: reject } : { copyTree: reject }) }
      const answer = await setup.apply({ plan, consent: "all" }, { ...ports, fs })
      expect(existsSync(target)).toBe(stage === "assets")
      expectFault(answer, shared, stage)
    }
  })

  test("#given a completed write #when the next decision is cancelled #then the stop names both stages", async () => {
    const { plan, ports, target } = await twoStagePlan()
    const controller = new AbortController()
    const answer = await setup.apply(
      {
        plan,
        consent: "each",
        decide: ({ id }) => {
          if (id === "assets") controller.abort()
          return "apply"
        },
      },
      ports,
      { signal: controller.signal },
    )
    expect(answer).toMatchObject({
      kind: "error",
      error: { code: "cancelled", details: { applied_stages: ["credentials"], stopped_before: "assets" } },
    })
    expect(existsSync(target)).toBe(true)
    expect(existsSync(join(ports.env.SENPI_CODING_AGENT_DIR, "skills", "example"))).toBe(false)
  })

  test("#given a skipped provider #when a replan notice fails before consent #then the failure names model choices", async () => {
    const shared = await directApplyError("notice unavailable")
    const ports = setupFixture()
    const provider = {
      npm: "@ai-sdk/openai-compatible",
      options: { baseURL: "https://example.invalid/v1" },
      models: { m1: { name: "M1" } },
    }
    writeFileSync(
      join(ports.env.XDG_CONFIG_HOME, "opencode", "opencode.json"),
      JSON.stringify({ model: "example/m1", provider: { example: provider } }),
    )
    const planned = await setup.plan({}, { ...ports, loadModelCatalog: async () => [] })
    if (planned.kind !== "ok") throw new Error("fixture plan failed")
    const answer = await setup.apply(
      { plan: planned.value, consent: "each", decide: ({ id }) => (id === "credentials" ? "apply" : "skip") },
      {
        ...ports,
        onProgress: () => {
          throw shared
        },
      },
    )
    if (answer.kind !== "error") throw new Error("expected a failed replan notice")
    expect(answer.error.details).toEqual({
      cause: shared.message,
      applied_stages: ["credentials"],
      failed_stage: "model-choices",
    })
  })

  test("#given a direct apply fault #when plan throws the same error #then it has no apply fields", async () => {
    const shared = await directApplyError("reused outside apply")
    expect(setupApplyFault(shared)).toEqual({ applied: [], stage: "credentials" })
    const answer = await setup.plan(
      {},
      {
        get home(): string {
          throw shared
        },
      },
    )
    if (answer.kind !== "error") throw new Error("expected a failed plan")
    expect(thrownBy(answer)).toBe(shared)
    expect(answer.error.details).toEqual({ cause: shared.message })
  })
})
