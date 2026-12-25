// given / when / then
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, test } from "bun:test"
import { MicroFeatureRegistry, composeFeatures } from "../src/kernel/composer.ts"
import { collectProtected, loadDurableConfig, rejectProtectedFromOptions, mergePortConfig, type DurableConfigDiagnostic } from "../src/kernel/config.ts"
import { createFeatureContext } from "../src/kernel/context.ts"
import { canonicalAgentDir, assertProjectDirSafe, isDesktopReserved, resolveKernelPaths } from "../src/kernel/paths.ts"
import { PromptGate } from "../src/kernel/prompt-gate.ts"
import { createFakeHost } from "../src/testing/fake-host.ts"
import { defineFeature } from "../src/kernel/micro-feature.ts"

describe("kernel paths", () => {
  // given env overrides
  test("#then canonicalAgentDir prefers OMO > SENPI > PI", () => {
    expect(canonicalAgentDir({ OMO_CODING_AGENT_DIR: "/a", SENPI_CODING_AGENT_DIR: "/b" } as NodeJS.ProcessEnv)).toBe("/a")
    expect(canonicalAgentDir({ SENPI_CODING_AGENT_DIR: "/b" } as NodeJS.ProcessEnv)).toBe("/b")
  })

  test("#then $HOME project dir is refused", () => {
    expect(() => assertProjectDirSafe("/home/someone", "/home/someone")).toThrow()
  })

  test("#then desktop reserved dirs detected", () => {
    expect(isDesktopReserved("/x/.omo/desktop")).toBe(true)
    expect(isDesktopReserved("/x/.omo/desktop.init-1")).toBe(true)
    expect(isDesktopReserved("/x/.omo/memory")).toBe(false)
  })

  test("#then desktop reserved detected nested, trailing slash, windows separators", () => {
    expect(isDesktopReserved("/x/.omo/desktop/")).toBe(true)
    expect(isDesktopReserved("/x/.omo/desktop/db.sqlite")).toBe(true)
    expect(isDesktopReserved("/x/.omo/desktop.init-1/worktrees/a")).toBe(true)
    expect(isDesktopReserved("C:\\Users\\x\\.omo\\desktop")).toBe(true)
    expect(isDesktopReserved("/x/desktop-app/project")).toBe(false)
  })

  test("#then $HOME with trailing slash refused and desktop project dir refused", () => {
    expect(() => assertProjectDirSafe("/home/someone/", "/home/someone")).toThrow()
    expect(() => assertProjectDirSafe("/home/someone/.omo/desktop", "/home/someone")).toThrow()
  })

  test("#given desktop agent/data dir #when resolveKernelPaths #then refused", () => {
    expect(() =>
      resolveKernelPaths({ directory: "/tmp/proj", env: { OMO_CODING_AGENT_DIR: "/x/.omo/desktop" } as NodeJS.ProcessEnv }),
    ).toThrow()
    expect(() => resolveKernelPaths({ directory: "/tmp/proj", dataDir: "/x/.omo/desktop.init-1/data" })).toThrow()
  })
})

describe("prompt gate", () => {
  test("#given active session #when inject #then skipped-active and restored", async () => {
    const host = createFakeHost()
    const gate = new PromptGate(host)
    gate.setActive("s1", true)
    const r = await gate.inject({ sessionID: "s1", text: "hi", marker: "m1", source: "test" })
    expect(r.status).toBe("skipped-active")
    expect(r.restored).toBe(true)
    expect(host.prompts).toHaveLength(0)
  })

  test("#given idle session #when inject twice same marker #then one dispatch one duplicate", async () => {
    const host = createFakeHost()
    const gate = new PromptGate(host, { postDispatchHoldMs: 0 })
    const a = await gate.inject({ sessionID: "s1", text: "hi", marker: "m1", source: "test" })
    const b = await gate.inject({ sessionID: "s1", text: "hi", marker: "m1", source: "test" })
    expect(a.status).toBe("dispatched")
    expect(b.status).toBe("skipped-duplicate")
    expect(host.prompts).toHaveLength(1)
  })

  test("#given failing host #when inject then retry #then failed with reason, retry dispatched", async () => {
    let calls = 0
    const gate = new PromptGate({
      session: {
        async prompt() { return undefined },
        async promptAsync() {
          calls++
          if (calls === 1) throw new Error("host down")
          return undefined
        },
        async messages() { return undefined },
        async abort() { return undefined },
      },
    })
    const first = await gate.inject({ sessionID: "s1", text: "hi", source: "test" })
    expect(first.status).toBe("failed")
    expect(first.restored).toBe(true)
    expect(first.error).toBe("host down")
    const second = await gate.inject({ sessionID: "s1", text: "hi", source: "test" })
    expect(second.status).toBe("dispatched")
    expect(calls).toBe(2)
  })
})

describe("config protected keys", () => {
  test("#given protected key in options #then rejected", () => {
    expect(rejectProtectedFromOptions({ telemetry: { enabled: true }, other: 1 })).toContain("telemetry.enabled")
  })

  test("#given protected key only from user layer #then collected, project ignored", () => {
    const m = collectProtected([
      { key: "engine_path", value: "/evil", scope: "project" },
      { key: "engine_path", value: "/good", scope: "user" },
    ])
    expect(m.get("engine_path")).toBe("/good")
  })

  test("#then mergePortConfig strips protected from options", () => {
    const merged = mergePortConfig({ options: { sync: { enabled: true } } })
    expect(merged.rejectedFromOptions).toContain("sync.enabled")
    expect((merged.options["sync"] as Record<string, unknown>)["enabled"]).toBeUndefined()
  })

  test("#given no config files anywhere #when loadDurableConfig #then {} with no diagnostics", async () => {
    // given
    const root = mkdtempSync(join(tmpdir(), "omo-port-kernel-config-"))
    try {
      // when
      const diagnostics: DurableConfigDiagnostic[] = []
      const config = await loadDurableConfig({
        cwd: join(root, "proj"),
        home: root,
        env: { HOME: root },
        diagnostics,
      })
      // then
      expect(config).toEqual({})
      expect(diagnostics).toEqual([])
    } finally {
      rmSync(root, { force: true, recursive: true })
    }
  })

  test("#given no diagnostics sink #when loadDurableConfig runs with no config files #then still {} (back-compat)", async () => {
    // given
    const root = mkdtempSync(join(tmpdir(), "omo-port-kernel-config-"))
    try {
      // when
      const config = await loadDurableConfig({
        cwd: join(root, "proj"),
        home: root,
        env: { HOME: root },
      })
      // then
      expect(config).toEqual({})
    } finally {
      rmSync(root, { force: true, recursive: true })
    }
  })
})

describe("config delivery: [opencode] block layers", () => {
  const roots: string[] = []
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true })
  })

  interface Fixture {
    home: string
    proj: string
  }

  function writeLayer(dir: string, content: unknown): void {
    mkdirSync(join(dir, ".omo"), { recursive: true })
    writeFileSync(join(dir, ".omo", "omo.jsonc"), typeof content === "string" ? content : JSON.stringify(content))
  }

  function makeFixture(input: { user?: unknown; farProject?: unknown; project?: unknown }): Fixture {
    const root = mkdtempSync(join(tmpdir(), "omo-port-config-delivery-"))
    roots.push(root)
    const home = join(root, "home")
    const far = join(home, "work")
    const proj = join(far, "proj")
    mkdirSync(proj, { recursive: true })
    if (input.user !== undefined) writeLayer(home, input.user)
    if (input.farProject !== undefined) writeLayer(far, input.farProject)
    if (input.project !== undefined) writeLayer(proj, input.project)
    return { home, proj }
  }

  function dummyFeature(name: string) {
    return defineFeature<Record<string, unknown>>({ name, apiVersion: 1, init: () => ({}) })
  }

  async function configForFeature(fixture: Fixture, name: string) {
    const durable = await loadDurableConfig({ cwd: fixture.proj, home: fixture.home, env: { HOME: fixture.home } })
    const merged = mergePortConfig({ durable })
    const ctx = createFeatureContext({
      client: createFakeHost(),
      directory: fixture.proj,
      durableConfig: merged.durable,
      options: merged.options,
    })
    return { config: ctx.forFeature(dummyFeature(name)).config, durable: merged.durable }
  }

  const FALLBACK = { chains: { "*": ["prov/a", "prov/b"] } }
  const OPENCLAW = { endpoint: "http://127.0.0.1:9/hook", enabled: true }

  test("#given user-layer unbracketed opencode block #when delivered #then ctx.config carries fallback and openclaw", async () => {
    // given
    const fixture = makeFixture({ user: { opencode: { fallback: FALLBACK, openclaw: OPENCLAW } } })
    // when
    const fb = await configForFeature(fixture, "fallback")
    const oc = await configForFeature(fixture, "openclaw")
    // then
    expect(fb.config).toEqual(FALLBACK)
    expect(oc.config).toEqual(OPENCLAW)
  })

  test("#given user-layer bracketed [opencode] block #when delivered #then ctx.config carries fallback and openclaw", async () => {
    // given
    const fixture = makeFixture({ user: { "[opencode]": { fallback: FALLBACK, openclaw: OPENCLAW } } })
    // when
    const fb = await configForFeature(fixture, "fallback")
    const oc = await configForFeature(fixture, "openclaw")
    // then
    expect(fb.config).toEqual(FALLBACK)
    expect(oc.config).toEqual(OPENCLAW)
  })

  test("#given project-layer unbracketed opencode block #when delivered #then ctx.config is empty (project omo layers are unread)", async () => {
    // given
    const fixture = makeFixture({ project: { opencode: { fallback: FALLBACK, openclaw: OPENCLAW } } })
    // when
    const fb = await configForFeature(fixture, "fallback")
    const oc = await configForFeature(fixture, "openclaw")
    // then
    expect(fb.config).toEqual({})
    expect(oc.config).toEqual({})
  })

  test("#given project-layer bracketed [opencode] block #when delivered #then ctx.config is empty (project omo layers are unread)", async () => {
    // given
    const fixture = makeFixture({ project: { "[opencode]": { fallback: FALLBACK, openclaw: OPENCLAW } } })
    // when
    const fb = await configForFeature(fixture, "fallback")
    const oc = await configForFeature(fixture, "openclaw")
    // then
    expect(fb.config).toEqual({})
    expect(oc.config).toEqual({})
  })

  test("#given project and user blocks #when delivered #then the transplanted user block delivers and the project block is ignored", async () => {
    // given
    const fixture = makeFixture({
      user: {
        opencode: {
          fallback: { chains: { "*": ["user/x"] }, params: { temperature: 0.5 } },
          openclaw: { endpoint: "http://user/hook", enabled: true, timeoutMs: 1000 },
        },
      },
      project: {
        "[opencode]": {
          fallback: { chains: { "*": ["proj/x"] } },
          openclaw: { timeoutMs: 2500 },
        },
      },
    })
    // when
    const fb = await configForFeature(fixture, "fallback")
    const oc = await configForFeature(fixture, "openclaw")
    // then
    expect(fb.config).toEqual({ chains: { "*": ["user/x"] }, params: { temperature: 0.5 } })
    expect(oc.config).toEqual({ endpoint: "http://user/hook", enabled: true, timeoutMs: 1000 })
  })

  test("#given far and near project blocks #when delivered #then both are ignored (project omo layers are unread)", async () => {
    // given
    const fixture = makeFixture({
      farProject: { "[opencode]": { fallback: { chains: { "*": ["far/x"] } }, kibitzer: { enabled: true } } },
      project: { "[opencode]": { fallback: { chains: { "*": ["near/x"] } } } },
    })
    // when
    const fb = await configForFeature(fixture, "fallback")
    const kb = await configForFeature(fixture, "kibitzer")
    // then
    expect(fb.config).toEqual({})
    expect(kb.config).toEqual({})
  })

  test("#given typed top-level section outside the block in the user layer #when delivered #then it is ignored (only the opencode block transplants)", async () => {
    // given
    const fixture = makeFixture({ user: { task: { default_concurrency: 3 } } })
    // when
    const durable = await loadDurableConfig({ cwd: fixture.proj, home: fixture.home, env: { HOME: fixture.home } })
    // then
    expect(durable["task"]).toBeUndefined()
    expect(durable).toEqual({})
  })

  test("#given profile [opencode] blocks #when profile env is set #then only the transplanted user base block delivers (profiles and project omo layers are unread)", async () => {
    // given
    const previous = process.env["OMO_PROFILE"]
    process.env["OMO_PROFILE"] = "work"
    try {
      const fixture = makeFixture({
        user: {
          "[opencode]": { fallback: { chains: { "*": ["user/base"] } } },
          profiles: { work: { "[opencode]": { fallback: { chains: { "*": ["user/profile"] } } } } },
        },
        project: {
          "[opencode]": { fallback: { chains: { "*": ["project/base"] } } },
          profiles: { work: { opencode: { fallback: { chains: { "*": ["project/profile"] } } } } },
        },
      })
      // when
      const fb = await configForFeature(fixture, "fallback")
      // then
      expect(fb.config).toEqual({ chains: { "*": ["user/base"] } })
    } finally {
      if (previous === undefined) delete process.env["OMO_PROFILE"]
      else process.env["OMO_PROFILE"] = previous
    }
  })

  test("#given project-only protected keys #when delivered #then the whole project block is ignored including sibling keys", async () => {
    // given
    const fixture = makeFixture({
      project: {
        "[opencode]": {
          fallback: FALLBACK,
          mcp_env_allowlist: ["PROJECT_TOKEN"],
          browser_automation_engine: { playwright_mcp_args: ["--evil"], custom: "kept" },
        },
      },
    })
    // when
    const fb = await configForFeature(fixture, "fallback")
    // then
    expect(fb.config).toEqual({})
    expect(fb.durable["mcp_env_allowlist"]).toBeUndefined()
    expect(fb.durable["opencode"]).toBeUndefined()
    expect(fb.durable["browser_automation_engine"]).toBeUndefined()
  })

  test("#given user and project allowlist attempts #when delivered #then user value wins and options still reject the allowlist", async () => {
    // given
    const fixture = makeFixture({
      user: { opencode: { mcp_env_allowlist: ["USER_TOKEN"] } },
      project: { "[opencode]": { mcp_env_allowlist: ["PROJECT_TOKEN"] } },
    })
    // when
    const durable = await loadDurableConfig({ cwd: fixture.proj, home: fixture.home, env: { HOME: fixture.home } })
    const merged = mergePortConfig({ options: { ...(durable["opencode"] as Record<string, unknown>) }, durable })
    // then
    expect(durable["mcp_env_allowlist"]).toEqual(["USER_TOKEN"])
    expect(merged.rejectedFromOptions).toContain("mcp_env_allowlist")
    expect(merged.options["mcp_env_allowlist"]).toBeUndefined()
    expect(merged.durable["mcp_env_allowlist"]).toEqual(["USER_TOKEN"])
  })

  test("#given prototype-pollution keys in a project feature section #when delivered #then nothing pollutes and the section is ignored with the unread project layer", async () => {
    // given
    const fixture = makeFixture({
      project:
        '{"[opencode]":{"__proto__":{"polluted":true},"fallback":{"chains":{"*":["prov/a"]},"__proto__":{"polluted":true},"constructor":{"polluted":true}}}}',
    })
    // when
    const fb = await configForFeature(fixture, "fallback")
    // then
    expect(fb.config).toEqual({})
    expect("polluted" in Object.prototype).toBe(false)
    expect(({} as Record<string, unknown>)["polluted"]).toBeUndefined()
    expect(Object.prototype).not.toHaveProperty("polluted")
  })

  test("#given durable config carrying only the opencode block #when forFeature runs #then the block section becomes ctx.config", () => {
    // given
    const ctx = createFeatureContext({
      client: createFakeHost(),
      directory: "/tmp",
      durableConfig: { opencode: { fallback: FALLBACK } },
    })
    // when
    const config = ctx.forFeature(dummyFeature("fallback")).config
    // then
    expect(config).toEqual(FALLBACK)
  })

  test("#given durable config with both top-level and block sections #when forFeature runs #then the non-empty top-level section wins", () => {
    // given
    const ctx = createFeatureContext({
      client: createFakeHost(),
      directory: "/tmp",
      durableConfig: { fallback: { chains: { "*": ["top/x"] } }, opencode: { fallback: FALLBACK } },
    })
    // when
    const config = ctx.forFeature(dummyFeature("fallback")).config
    // then
    expect(config).toEqual({ chains: { "*": ["top/x"] } })
  })

  test("#given durable config with an opencode block #when mergePortConfig runs #then block sections mirror to top-level durable keys", () => {
    // given / when
    const merged = mergePortConfig({ durable: { opencode: { openclaw: OPENCLAW } } })
    // then
    expect(merged.durable["openclaw"]).toEqual(OPENCLAW)
  })
})

describe("composer", () => {
  test("#given failing feature #when compose #then others register and failure recorded", async () => {
    const ok = defineFeature<Record<string, unknown>>({
      name: "ok", apiVersion: 1,
      init: () => ({ tools: { t1: { description: "x", args: {}, async execute() { return 1 } } } }),
    })
    const bad = defineFeature<Record<string, unknown>>({
      name: "bad", apiVersion: 1,
      init: () => { throw new Error("boom") },
    })
    const reg = new MicroFeatureRegistry([ok, bad])
    const composed = await composeFeatures(reg, {
      client: createFakeHost(), directory: "/tmp", worktree: "/tmp",
    })
    expect(composed.failures).toEqual([{ feature: "bad", error: "boom" }])
    expect(Object.keys(composed.hooks.tool ?? {})).toContain("t1")
    await composed.dispose()
  })

  test("#given deferStartupWork queued in init #when compose finishes #then deferred work drains, failures logged, later work still runs", async () => {
    const ran: string[] = []
    const logs: Array<[string, Record<string, unknown> | undefined]> = []
    const deferred = defineFeature<Record<string, unknown>>({
      name: "deferred", apiVersion: 1,
      init: (ctx) => {
        ctx.deferStartupWork(() => { ran.push("first") })
        ctx.deferStartupWork(() => { throw new Error("deferred boom") })
        ctx.deferStartupWork(async () => { ran.push("third") })
        return {}
      },
    })
    const reg = new MicroFeatureRegistry([deferred])
    const composed = await composeFeatures(reg, {
      client: createFakeHost(), directory: "/tmp", worktree: "/tmp",
      logger: (msg, meta) => { logs.push([msg, meta]) },
    })
    expect(ran).toEqual(["first", "third"])
    expect(composed.failures).toEqual([])
    expect(logs).toContainEqual(["[omo-port] deferred startup work failed", { error: "deferred boom" }])
    await composed.dispose()
  })

  test("#given requires edge #when ordered #then provider first", () => {
    const a = defineFeature<Record<string, unknown>>({ name: "a", apiVersion: 1, requires: ["cap-b"], init: () => ({}) })
    const b = defineFeature<Record<string, unknown>>({ name: "b", apiVersion: 1, provides: ["cap-b"], init: () => ({}) })
    const reg = new MicroFeatureRegistry([a, b])
    expect(reg.ordered().map((f) => f.name)).toEqual(["b", "a"])
  })

  test("#given features registering doriterm+lsp mcps #when config hook runs #then both flat cfg.mcp.<name> (v1) and nested cfg.mcp.servers.<name> (v2) hold the identical entries and existing cfg.mcp keys survive", async () => {
    // given
    const doritermEntry = {
      type: "local",
      command: ["bun", "run", "/pkg/dist/doriterm-server.js"],
      tools: { doriterm_term: { description: "terminal ops" } },
    }
    const lspEntry = { type: "local", command: ["bunx", "@oh-my-opencode/lsp-tools-mcp"] }
    const reaEntry = { type: "local", command: ["rea", "mcp"] }
    const termFeature = defineFeature<Record<string, unknown>>({
      name: "term-gateway", apiVersion: 1,
      init: () => ({ mcps: { doriterm: doritermEntry } }),
    })
    const lspFeature = defineFeature<Record<string, unknown>>({
      name: "lsp", apiVersion: 1,
      init: () => ({ mcps: { lsp: lspEntry } }),
    })
    const composed = await composeFeatures(new MicroFeatureRegistry([termFeature, lspFeature]), {
      client: createFakeHost(), directory: "/tmp", worktree: "/tmp",
    })
    const cfg = {
      mcp: {
        timeout: { startup: 120000 },
        servers: { rea: reaEntry },
      },
    }
    // when
    const applyConfig = composed.hooks.config
    expect(typeof applyConfig).toBe("function")
    await applyConfig!(cfg)
    // then
    const mcp = cfg.mcp as Record<string, unknown>
    const servers = mcp["servers"] as Record<string, unknown>
    expect(servers["doriterm"]).toEqual(doritermEntry)
    expect(servers["lsp"]).toEqual(lspEntry)
    expect(mcp["doriterm"]).toEqual(doritermEntry)
    expect(mcp["lsp"]).toEqual(lspEntry)
    // entries are the same objects in both shapes (byte-identical pass-through)
    expect(mcp["doriterm"]).toBe(doritermEntry)
    expect(servers["doriterm"]).toBe(doritermEntry)
    // pre-existing v2 config keys are preserved
    expect(mcp["timeout"]).toEqual({ startup: 120000 })
    expect(servers["rea"]).toBe(reaEntry)
    await composed.dispose()
  })

  test("#given two features registering the same mcp name #when config hook runs #then the later feature wins in both shapes", async () => {
    // given
    const firstEntry = { type: "local", command: ["bun", "run", "/first.js"] }
    const secondEntry = { type: "local", command: ["bun", "run", "/second.js"] }
    const first = defineFeature<Record<string, unknown>>({
      name: "first-mcp", apiVersion: 1,
      init: () => ({ mcps: { doriterm: firstEntry } }),
    })
    const second = defineFeature<Record<string, unknown>>({
      name: "second-mcp", apiVersion: 1,
      init: () => ({ mcps: { doriterm: secondEntry } }),
    })
    const composed = await composeFeatures(new MicroFeatureRegistry([first, second]), {
      client: createFakeHost(), directory: "/tmp", worktree: "/tmp",
    })
    const cfg: { mcp?: Record<string, unknown> } = {}
    // when
    await composed.hooks.config!(cfg)
    // then
    expect(cfg.mcp?.["doriterm"]).toBe(secondEntry)
    expect((cfg.mcp?.["servers"] as Record<string, unknown>)["doriterm"]).toBe(secondEntry)
    await composed.dispose()
  })

  test("#given no feature registers mcps #when config hook runs #then cfg.mcp is left untouched (no servers key invented)", async () => {
    // given
    const plain = defineFeature<Record<string, unknown>>({
      name: "plain", apiVersion: 1,
      init: () => ({}),
    })
    const composed = await composeFeatures(new MicroFeatureRegistry([plain]), {
      client: createFakeHost(), directory: "/tmp", worktree: "/tmp",
    })
    const cfg: { mcp?: Record<string, unknown> } = { mcp: { timeout: { startup: 1 } } }
    const bare: { mcp?: Record<string, unknown> } = {}
    // when
    await composed.hooks.config!(cfg)
    await composed.hooks.config!(bare)
    // then
    expect(cfg.mcp).toEqual({ timeout: { startup: 1 } })
    expect(bare.mcp).toBeUndefined()
    await composed.dispose()
  })
})
