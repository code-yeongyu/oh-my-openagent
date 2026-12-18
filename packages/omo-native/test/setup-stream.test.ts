import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import {
  staleSetupTargets,
  SETUP_SOURCES,
  applySetupStages,
  collectSetupPlans,
  scanSetup,
  type SetupStageResult,
} from "../bin/lib/setup-stream.js"

const roots: string[] = []
// Imported as a real key: the product refuses fixed fixture markers (#16885), so each run draws its own.
const SECRET_A = `sk-a-${crypto.randomUUID()}`
const SECRET_B = `sk-b-${crypto.randomUUID()}`

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function write(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content)
}

type Fixture = { home: string; agentDir: string; env: Record<string, string> }

function fixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), "omo-setup-stream-"))
  roots.push(root)
  const home = join(root, "home")
  write(
    join(home, ".local", "share", "opencode", "auth.json"),
    JSON.stringify({
      openai: { type: "api", key: SECRET_A },
      anthropic: { type: "oauth", refresh: "r", access: "a", expires: 1 },
      myco: { type: "api", key: SECRET_B },
    }),
  )
  write(
    join(home, ".config", "opencode", "opencode.json"),
    JSON.stringify({
      model: "openai/gpt-5",
      mcp: { ctx: { type: "local", command: ["npx", "ctx"] } },
      provider: {
        myco: {
          npm: "@ai-sdk/openai-compatible",
          options: { baseURL: "https://example.invalid/v1" },
          models: { m1: { name: "M1" } },
        },
      },
    }),
  )
  write(
    join(home, ".config", "opencode", "skills", "my-skill", "SKILL.md"),
    "---\nname: my-skill\ndescription: d\n---\nbody\n",
  )
  return { home, agentDir: join(home, ".omo", "agent"), env: { HOME: home } }
}

function catalogSpy() {
  const calls: number[] = []
  const loadModelCatalog = async () => {
    calls.push(Date.now())
    return [{ id: "openai", getModels: () => [{ id: "gpt-5" }] }]
  }
  return { calls, loadModelCatalog }
}

async function drain(stream: AsyncIterable<SetupStageResult>): Promise<SetupStageResult[]> {
  const results: SetupStageResult[] = []
  for await (const result of stream) results.push(result)
  return results
}

describe("setup-stream", () => {
  test("#given an OpenCode setup #when the scan streams with custom providers on #then every stage arrives once, in order, with its items", async () => {
    const { home, agentDir, env } = fixture()
    const { loadModelCatalog } = catalogSpy()
    const results = await drain(scanSetup({ home, env, loadModelCatalog }, agentDir, { includeCustomProviders: true }))

    expect(results.map((result) => result.source)).toEqual([...SETUP_SOURCES])
    expect(SETUP_SOURCES).toEqual(["detect", "providers", "credentials", "assets", "model-choices"])
    const items = Object.fromEntries(results.map((result) => [result.source, result.items]))
    expect(items.detect).toContainEqual(expect.objectContaining({ id: "opencode", kind: "harness", state: "found" }))
    expect(items.providers).toContainEqual(expect.objectContaining({ id: "myco", kind: "provider", state: "import" }))
    expect(items.credentials).toContainEqual(
      expect.objectContaining({ id: "openai", kind: "api-key", state: "import" }),
    )
    expect(items.credentials).toContainEqual(
      expect.objectContaining({ id: "anthropic", kind: "oauth", state: "login" }),
    )
    expect(items.assets).toContainEqual(expect.objectContaining({ id: "ctx", kind: "mcp", state: "import" }))
    expect(items.assets).toContainEqual(expect.objectContaining({ id: "my-skill", kind: "skill", state: "import" }))
    expect(items["model-choices"]).toContainEqual(
      expect.objectContaining({ id: "default model", kind: "default", state: "import" }),
    )
    // Items travel over RPC: a key never rides in one.
    const serialized = JSON.stringify(results.map((result) => result.items))
    expect(serialized).not.toContain(SECRET_A)
    expect(serialized).not.toContain(SECRET_B)
  })

  test("#given custom providers off (the default) #when the scan streams #then the provider stage is disabled and its key stays unmapped", async () => {
    const { home, agentDir, env } = fixture()
    const { loadModelCatalog } = catalogSpy()
    const results = await drain(scanSetup({ home, env, loadModelCatalog }, agentDir))

    const providers = results.find((result) => result.source === "providers")
    expect(providers?.disabled).toBe(true)
    expect(providers?.items).toEqual([])
    expect(providers?.plan.pending).toBe(0)
    const credentials = results.find((result) => result.source === "credentials")
    expect(credentials?.items).toContainEqual(
      expect.objectContaining({ id: "myco", kind: "api-key", state: "unmapped" }),
    )
  })

  test("#given a consumer reading one stage at a time #when it has read four stages #then the model-choice stage has not loaded the model catalog yet", async () => {
    const { home, agentDir, env } = fixture()
    const { calls, loadModelCatalog } = catalogSpy()
    const stream = scanSetup({ home, env, loadModelCatalog }, agentDir, { includeCustomProviders: true })[
      Symbol.asyncIterator
    ]()
    for (let index = 0; index < 4; index++) expect((await stream.next()).done).toBe(false)
    expect(calls).toHaveLength(0)
    const last = await stream.next()
    expect(last.value?.source).toBe("model-choices")
    expect(calls).toHaveLength(1)
    expect((await stream.next()).done).toBe(true)
  })

  test("#given collected plans #when only the credential stage is accepted #then only auth.json is written", async () => {
    const { home, agentDir, env } = fixture()
    const { loadModelCatalog } = catalogSpy()
    const { inventory, plans } = await collectSetupPlans(
      scanSetup({ home, env, loadModelCatalog }, agentDir, { includeCustomProviders: true }),
    )
    expect(inventory.harnesses.map((harness) => harness.id)).toContain("opencode")

    const reported: string[] = []
    const applied = await applySetupStages(
      plans,
      async (stage) => stage.id === "credentials",
      (line) => reported.push(line),
    )

    expect([...applied]).toEqual(["credentials"])
    expect(JSON.parse(readFileSync(join(agentDir, "auth.json"), "utf8")).openai).toBeDefined()
    expect(existsSync(join(agentDir, "mcp.json"))).toBe(false)
    expect(existsSync(join(agentDir, "models.json"))).toBe(false)
    expect(existsSync(join(agentDir, "settings.json"))).toBe(false)
  })

  test("#given a target edited after planning #when apply runs with a stale guard #then it writes nothing and names the path", async () => {
    const { home, agentDir, env } = fixture()
    const { loadModelCatalog } = catalogSpy()
    const { plans } = await collectSetupPlans(
      scanSetup({ home, env, loadModelCatalog }, agentDir, { includeCustomProviders: true }),
    )
    // The engine refreshes a token into auth.json after the plan read it.
    write(
      join(agentDir, "auth.json"),
      JSON.stringify({ anthropic: { type: "oauth", access: "a2", refresh: "r2", expires: 2 } }, null, 2),
    )
    const staleGuard = (stageId: string) => (stageId === "credentials" ? [join(agentDir, "auth.json")] : [])

    await expect(
      applySetupStages(
        plans,
        () => true,
        () => {},
        { staleGuard },
      ),
    ).rejects.toThrow(/changed since planning/)

    const auth = JSON.parse(readFileSync(join(agentDir, "auth.json"), "utf8"))
    expect(auth.anthropic.refresh).toBe("r2")
    expect(auth.openai).toBeUndefined()
  })

  test("#given a skill directory created after planning #when the stale targets are read #then it counts as changed (#10496 review)", async () => {
    const { home, agentDir, env } = fixture()
    const { loadModelCatalog } = catalogSpy()
    const { plans } = await collectSetupPlans(
      scanSetup({ home, env, loadModelCatalog }, agentDir, { includeCustomProviders: true }),
    )
    const skillDir = join(agentDir, "skills", "my-skill")
    expect(staleSetupTargets(plans, ["assets"])).not.toContain(skillDir)
    mkdirSync(skillDir, { recursive: true })

    expect(staleSetupTargets(plans, ["assets"])).toContain(skillDir)
  })

  test("#given a credential store #when apply runs with writeAuth #then keys land through the store and merge with what it already holds", async () => {
    const { home, agentDir, env } = fixture()
    const { loadModelCatalog } = catalogSpy()
    const { plans } = await collectSetupPlans(scanSetup({ home, env, loadModelCatalog }, agentDir))
    const target = join(agentDir, "auth.json")
    const calls: string[] = []
    const writeAuth = async (path: string, additions: ReadonlyArray<{ provider: string; key: string }>) => {
      expect(path).toBe(target)
      let entries: Record<string, unknown> = {}
      try {
        entries = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>
      } catch {
        /* absent */
      }
      // A store writes under its lock and keeps whatever it already holds - a concurrent login survives.
      for (const item of additions) {
        calls.push(item.provider)
        entries[item.provider] = { type: "api_key", key: item.key }
      }
      write(path, JSON.stringify(entries, null, 2))
    }

    const applied = await applySetupStages(
      plans,
      (stage) => stage.id === "credentials",
      () => {},
      { writeAuth },
    )

    expect([...applied]).toEqual(["credentials"])
    expect(calls).toEqual(["openai"])
    const auth = JSON.parse(readFileSync(target, "utf8"))
    expect(auth.openai).toEqual({ type: "api_key", key: SECRET_A })
    expect(auth.anthropic).toBeUndefined()
  })
})

describe("setup-stream commandcode", () => {
  // A home with no OpenCode config at all: the Command Code preset is setup's own finding.
  function commandCodeFixture(env: Record<string, string>): Fixture {
    const root = mkdtempSync(join(tmpdir(), "omo-setup-stream-cc-"))
    roots.push(root)
    const home = join(root, "home")
    return { home, agentDir: join(home, ".omo", "agent"), env: { HOME: home, ...env } }
  }

  const SENTINEL = "SK-CMD-SENTINEL-STREAM"

  test("#given no OpenCode config and CMD_API_KEY set #when the scan plans with custom providers on #then the providers stage plans the Command Code preset", async () => {
    // given
    const { home, agentDir, env } = commandCodeFixture({ CMD_API_KEY: SENTINEL })

    // when
    const results = await drain(scanSetup({ home, env }, agentDir, { includeCustomProviders: true }))

    // then
    const providers = results.find((result) => result.source === "providers")
    expect(providers?.items).toContainEqual({
      id: "commandcode",
      kind: "provider",
      state: "import",
      detail: "13 model(s)",
    })
    // Items travel over RPC: a key never rides in one.
    expect(JSON.stringify(results.map((result) => result.items))).not.toContain(SENTINEL)
  })

  test("#given collected plans #when apply accepts them #then one commandcode entry lands in models.json with both wires, and the key lands in auth.json as the env reference", async () => {
    // given
    const { home, agentDir, env } = commandCodeFixture({ CMD_API_KEY: SENTINEL })
    const { plans } = await collectSetupPlans(scanSetup({ home, env }, agentDir, { includeCustomProviders: true }))

    // when
    const applied = await applySetupStages(
      plans,
      (stage) => stage.id === "providers",
      () => {},
    )

    // then
    expect([...applied]).toEqual(["providers"])
    const models = JSON.parse(readFileSync(join(agentDir, "models.json"), "utf8")).providers
    expect(Object.keys(models)).toEqual(["commandcode"])
    expect(models.commandcode.name).toBe("Command Code")
    expect(models.commandcode.baseUrl).toBe("https://api.commandcode.ai/provider/v1")
    expect(models.commandcode.api).toBe("openai-completions")
    expect(models.commandcode.models.length).toBeGreaterThanOrEqual(8)
    const claude = models.commandcode.models.find((model: { id: string }) => model.id === "claude-sonnet-4-6")
    expect(claude.api).toBe("anthropic-messages")
    expect(claude.baseUrl).toBe("https://api.commandcode.ai/provider")
    expect(claude.maxTokens).toBe(32000)
    expect(models.commandcode.models.some((model: { id: string }) => model.id === "deepseek/deepseek-v4-pro")).toBe(
      true,
    )
    // The engine interpolates the `${NAME}` reference; the env value itself is never stored.
    const authText = readFileSync(join(agentDir, "auth.json"), "utf8")
    expect(JSON.parse(authText).commandcode).toEqual({ type: "api_key", key: `\${CMD_API_KEY}` })
    expect(readFileSync(join(agentDir, "models.json"), "utf8")).not.toContain(SENTINEL)
    expect(authText).not.toContain(SENTINEL)
  })

  test("#given only COMMANDCODE_API_KEY #then it is used, and #given both #then CMD_API_KEY wins", async () => {
    // given
    const { home, agentDir, env } = commandCodeFixture({ COMMANDCODE_API_KEY: SENTINEL })
    const { plans } = await collectSetupPlans(scanSetup({ home, env }, agentDir, { includeCustomProviders: true }))

    // then
    const providers = plans.providers as { result: { added: Array<{ id: string; key: { source: string } }> } }
    expect(providers.result.added[0]?.id).toBe("commandcode")
    expect(providers.result.added[0]?.key.source).toBe("environment variable COMMANDCODE_API_KEY")

    // given: both env vars set
    const both = await drain(
      scanSetup({ home, env: { ...env, CMD_API_KEY: SENTINEL } }, agentDir, { includeCustomProviders: true }),
    )
    const providersBoth = both.find((result) => result.source === "providers")
    expect(providersBoth?.items).toContainEqual(expect.objectContaining({ id: "commandcode", state: "import" }))
  })

  test("#given no key env var #when the scan plans #then nothing is planned for Command Code", async () => {
    // given
    const { home, agentDir, env } = commandCodeFixture({})

    // when
    const results = await drain(scanSetup({ home, env }, agentDir, { includeCustomProviders: true }))

    // then
    const providers = results.find((result) => result.source === "providers")
    expect(providers?.items).toEqual([])
    expect(providers?.plan.pending).toBe(0)
    expect(existsSync(join(agentDir, "models.json"))).toBe(false)
  })

  test("#given the user's own provider.commandcode block in OpenCode #when the scan plans #then their entry wins and the preset is not added behind it", async () => {
    // given
    const root = mkdtempSync(join(tmpdir(), "omo-setup-stream-cc-"))
    roots.push(root)
    const home = join(root, "home")
    write(
      join(home, ".config", "opencode", "opencode.json"),
      JSON.stringify({
        provider: {
          commandcode: {
            npm: "@ai-sdk/openai-compatible",
            options: { baseURL: "https://mine.example/v1", apiKey: "their-key" },
            models: { m1: {} },
          },
        },
      }),
    )
    const agentDir = join(home, ".omo", "agent")

    // when
    const { plans } = await collectSetupPlans(
      scanSetup({ home, env: { HOME: home, CMD_API_KEY: SENTINEL } }, agentDir, { includeCustomProviders: true }),
    )

    // then
    const providers = plans.providers as { result: { added: Array<{ id: string; config: { baseUrl: string } }> } }
    expect(providers.result.added.map((provider) => provider.id)).toEqual(["commandcode"])
    expect(providers.result.added[0]?.config.baseUrl).toBe("https://mine.example/v1")

    // when
    await applySetupStages(
      plans,
      (stage) => stage.id === "providers",
      () => {},
    )

    // then
    const models = JSON.parse(readFileSync(join(agentDir, "models.json"), "utf8")).providers
    expect(models.commandcode.baseUrl).toBe("https://mine.example/v1")
    expect(models.commandcode.models.map((model: { id: string }) => model.id)).toEqual(["m1"])
    expect(JSON.parse(readFileSync(join(agentDir, "auth.json"), "utf8")).commandcode).toEqual({
      type: "api_key",
      key: "their-key",
    })
  })
})
