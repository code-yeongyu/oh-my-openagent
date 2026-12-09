/// <reference types="bun-types" />
import { createOpencodeClient } from "@opencode-ai/sdk"
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { _resetConfirmedMissesForTesting, confirmRequestedModels } from "./available-models"
import { resolveCategoryExecution } from "./category-resolver"
import { resolveSubagentModel } from "./subagent-model-resolution"
import {
  _resetMemCacheForTesting,
  readProviderModelsCache,
  writeProviderModelsCache,
} from "../../shared/connected-providers-cache"
import { getOmoOpenCodeCacheDir } from "../../shared/data-path"

// The production plugin client is the v1 SDK client: its live catalog is `provider.list` (GET /provider). These tests
// drive the installed SDK client against a wire-level server instead of an invented client shape.
type Mode = "catalog" | "hang" | "fail"
type Catalog = Array<{ provider: string; id: string }>

let cacheHome: string | undefined
let server: ReturnType<typeof Bun.serve> | undefined
const originalCacheHome = process.env.XDG_CACHE_HOME

beforeEach(() => {
  cacheHome = mkdtempSync(join(tmpdir(), "delegate-live-confirm-"))
  process.env.XDG_CACHE_HOME = cacheHome
  _resetMemCacheForTesting()
  _resetConfirmedMissesForTesting()
})

afterEach(() => {
  server?.stop(true)
  server = undefined
  _resetMemCacheForTesting()
  _resetConfirmedMissesForTesting()
  if (originalCacheHome === undefined) delete process.env.XDG_CACHE_HOME
  else process.env.XDG_CACHE_HOME = originalCacheHome
  if (cacheHome) rmSync(cacheHome, { recursive: true, force: true })
  cacheHome = undefined
})

function liveCatalog(catalog: Catalog, mode: Mode = "catalog") {
  const calls = { n: 0 }
  server = Bun.serve({
    port: 0,
    fetch(request) {
      if (new URL(request.url).pathname !== "/provider") return new Response("not found", { status: 404 })
      calls.n++
      if (mode === "fail") return Response.json({ message: "catalog offline" }, { status: 500 })
      if (mode === "hang") {
        // Never answers; released only when the client gives up, so the server can stop cleanly.
        return new Promise<Response>((resolve) =>
          request.signal.addEventListener("abort", () => resolve(new Response(null, { status: 499 })), { once: true }),
        )
      }
      const providers = new Map<string, Record<string, { id: string }>>()
      for (const row of catalog)
        providers.set(row.provider, { ...providers.get(row.provider), [row.id]: { id: row.id } })
      return Response.json({
        all: [...providers].map(([id, models]) => ({ id, models })),
        connected: [...providers.keys()],
        default: {},
      })
    },
  })
  const client = createOpencodeClient({ baseUrl: server.url.origin })
  return { client, calls }
}

describe("confirmRequestedModels against the SDK client's provider catalog", () => {
  const cached = new Set(["fixture/model-a", "fixture/model-b", "fixture/model-c"])

  test("a requested model the cache lacks is confirmed with one provider.list read", async () => {
    const { client, calls } = liveCatalog([
      { provider: "fixture", id: "model-d" },
      { provider: "other", id: "x" },
    ])
    const out = await confirmRequestedModels(client as never, cached, ["fixture/model-d"])
    expect(out.has("fixture/model-d")).toBe(true)
    expect(out.has("other/x")).toBe(false)
    expect(calls.n).toBe(1)
  })

  test("a model the resolver already matches fuzzily (dated id, dotted or dashed spelling) needs no live read", async () => {
    const { client, calls } = liveCatalog([{ provider: "fixture", id: "model-d" }])
    const dated = new Set(["fixture/model-d-20250101", "fixture/gpt-5.4"])
    expect(await confirmRequestedModels(client as never, dated, ["fixture/model-d"])).toBe(dated)
    expect(await confirmRequestedModels(client as never, dated, ["fixture/gpt-5-4"])).toBe(dated)
    expect(calls.n).toBe(0)
  })

  test("a live miss is read once: the next resolution of the same absent model makes no request", async () => {
    const { client, calls } = liveCatalog([{ provider: "fixture", id: "model-a" }])
    expect((await confirmRequestedModels(client as never, cached, ["fixture/model-z"])).has("fixture/model-z")).toBe(
      false,
    )
    expect((await confirmRequestedModels(client as never, cached, ["fixture/model-z"])).has("fixture/model-z")).toBe(
      false,
    )
    expect(calls.n).toBe(1)
  })

  test("a remembered miss is asked again once it expires or the provider's cached catalog changes", async () => {
    const { client, calls } = liveCatalog([{ provider: "fixture", id: "model-a" }])
    let clock = 0
    const now = () => clock
    await confirmRequestedModels(client as never, cached, ["fixture/model-z"], { now })
    await confirmRequestedModels(client as never, new Set([...cached, "fixture/model-e"]), ["fixture/model-z"], { now })
    expect(calls.n).toBe(2)
    clock = 10 * 60_000
    await confirmRequestedModels(client as never, new Set([...cached, "fixture/model-e"]), ["fixture/model-z"], { now })
    expect(calls.n).toBe(3)
  })

  test("a catalog read that never answers is abandoned at the deadline and keeps the cached catalog", async () => {
    const { client, calls } = liveCatalog([], "hang")
    const out = await confirmRequestedModels(client as never, cached, ["fixture/model-d"], { deadlineMs: 50 })
    expect(out).toBe(cached)
    expect(calls.n).toBe(1)
  })

  test("a failed read is not a confirmed miss: the next resolution asks again", async () => {
    const { client, calls } = liveCatalog([], "fail")
    expect(await confirmRequestedModels(client as never, cached, ["fixture/model-d"])).toBe(cached)
    expect(await confirmRequestedModels(client as never, cached, ["fixture/model-d"])).toBe(cached)
    expect(calls.n).toBe(2)
  })

  test("no live read when the requested model is cached, absent, or on a provider the cache does not serve", async () => {
    const { client, calls } = liveCatalog([{ provider: "fixture", id: "model-d" }])
    expect(await confirmRequestedModels(client as never, cached, ["fixture/model-b"])).toBe(cached)
    expect(await confirmRequestedModels(client as never, cached, [undefined])).toBe(cached)
    expect(await confirmRequestedModels(client as never, cached, ["elsewhere/model-d"])).toBe(cached)
    expect(calls.n).toBe(0)
  })
})

type ResolutionPath = "category" | "subagent"

function resolutionFixture(catalog: Catalog, mode: Mode = "catalog") {
  const metadata = { id: "model-a", name: "Keep this metadata", limit: { context: 200_000, output: 4096 } }
  const other = [{ id: "keep-other", limit: { context: 100_000 } }]
  writeProviderModelsCache({
    models: { fixture: [metadata, { id: "model-b" }, { id: "model-c" }], other },
    connected: ["fixture", "other"],
  })
  const cacheFile = join(getOmoOpenCodeCacheDir(), "provider-models.json")
  const before = readFileSync(cacheFile, "utf8")
  const { client, calls } = liveCatalog(catalog, mode)
  const resolve = async (path: ResolutionPath, requested = "fixture/model-d") => {
    const configured = { model: requested, variant: "high", fallback_models: ["fixture/model-c"] }
    if (path === "category") {
      return resolveCategoryExecution(
        { category: "unspecified-high" } as never,
        { client, userCategories: { "unspecified-high": configured } } as never,
        undefined,
        undefined,
      )
    }
    return resolveSubagentModel(
      "explore",
      { name: "explore", model: { providerID: "fixture", modelID: "model-b" } } as never,
      { client, agentOverrides: { explore: configured } } as never,
    )
  }
  return { metadata, other, client, calls, cacheFile, before, resolve }
}

describe("live confirmation through production delegate resolution with the SDK client", () => {
  for (const path of ["category", "subagent"] as const) {
    test(`${path}: an exact live hit is requested, used and persisted, so a cold cache read needs no second request`, async () => {
      const fixture = resolutionFixture([
        { provider: "fixture", id: "model-d" },
        { provider: "unconnected", id: "model-new" },
      ])

      const first = await fixture.resolve(path)
      expect(first.categoryModel).toMatchObject({ providerID: "fixture", modelID: "model-d", variant: "high" })
      expect(first.fallbackChain).toEqual([{ providers: ["fixture"], model: "model-c" }])
      expect(fixture.calls.n).toBe(1)

      _resetMemCacheForTesting()
      const cache = readProviderModelsCache()
      expect(cache?.models.fixture).toContainEqual({ id: "model-d" })
      expect(cache?.models.fixture[0]).toEqual(fixture.metadata)
      expect(cache?.models.other).toEqual(fixture.other)
      expect(cache?.connected).toEqual(["fixture", "other"])
      expect(cache?.models.unconnected).toBeUndefined()

      const second = await fixture.resolve(path)
      expect(second.categoryModel?.modelID).toBe("model-d")
      expect(fixture.calls.n).toBe(1)
    })

    test(`${path}: a live miss keeps fallback, does not rewrite the cache, and is not requested again`, async () => {
      const fixture = resolutionFixture([{ provider: "fixture", id: "model-c" }])
      expect((await fixture.resolve(path)).categoryModel?.modelID).toBe("model-c")
      expect((await fixture.resolve(path)).categoryModel?.modelID).toBe("model-c")
      expect(fixture.calls.n).toBe(1)
      expect(readFileSync(fixture.cacheFile, "utf8")).toBe(fixture.before)
    })

    test(`${path}: a failed live read keeps fallback and does not rewrite the cache`, async () => {
      const fixture = resolutionFixture([], "fail")
      expect((await fixture.resolve(path)).categoryModel?.modelID).toBe("model-c")
      expect(fixture.calls.n).toBe(1)
      expect(readFileSync(fixture.cacheFile, "utf8")).toBe(fixture.before)
    })

    test(`${path}: absent providers keep existing fallback without a live read or cache rewrite`, async () => {
      const fixture = resolutionFixture([{ provider: "unconnected", id: "model-d" }])
      expect((await fixture.resolve(path, "unconnected/model-d")).categoryModel?.modelID).toBe("model-c")
      expect(fixture.calls.n).toBe(0)
      expect(readFileSync(fixture.cacheFile, "utf8")).toBe(fixture.before)
    })

    test(`${path}: a variant-qualified request refreshes the base model ID only`, async () => {
      const fixture = resolutionFixture([{ provider: "fixture", id: "model-d" }])
      const result = await fixture.resolve(path, "fixture/model-d(high)")
      expect(result.categoryModel).toMatchObject({ providerID: "fixture", modelID: "model-d", variant: "high" })
      expect(readProviderModelsCache()?.models.fixture).toContainEqual({ id: "model-d" })
      expect((await fixture.resolve(path, "fixture/model-d(high)")).categoryModel?.modelID).toBe("model-d")
      expect(fixture.calls.n).toBe(1)
    })
  }

  test("category: a configured chain confirms its primary before the availability gate rejects it", async () => {
    const fixture = resolutionFixture([{ provider: "fixture", id: "model-d" }])
    const result = await resolveCategoryExecution(
      { category: "unspecified-high" } as never,
      { client: fixture.client, userCategories: { "unspecified-high": { models: ["fixture/model-d"] } } } as never,
      undefined,
      undefined,
    )
    expect(result.error).toBeUndefined()
    expect(result.categoryModel?.modelID).toBe("model-d")
    expect(fixture.calls.n).toBe(1)
    expect(readProviderModelsCache()?.models.fixture).toContainEqual({ id: "model-d" })
  })

  test("category: a configured chain that also misses live remains an availability error", async () => {
    const fixture = resolutionFixture([{ provider: "fixture", id: "model-c" }])
    const result = await resolveCategoryExecution(
      { category: "unspecified-high" } as never,
      { client: fixture.client, userCategories: { "unspecified-high": { models: ["fixture/model-d"] } } } as never,
      undefined,
      undefined,
    )
    expect(result.error).toContain("Configured model chain is unavailable")
    expect(result.categoryModel).toBeUndefined()
    expect(fixture.calls.n).toBe(1)
    expect(readFileSync(fixture.cacheFile, "utf8")).toBe(fixture.before)
  })

  test("a targeted refresh preserves the legacy string cache representation", async () => {
    const fixture = resolutionFixture([{ provider: "fixture", id: "model-d" }])
    writeProviderModelsCache({ models: { fixture: ["model-a", "model-b", "model-c"] }, connected: ["fixture"] })
    expect((await fixture.resolve("subagent")).categoryModel?.modelID).toBe("model-d")
    _resetMemCacheForTesting()
    expect(readProviderModelsCache()?.models.fixture).toEqual(["model-a", "model-b", "model-c", "model-d"])
  })

  test("a cache write failure does not discard the exact model confirmed live", async () => {
    const fixture = resolutionFixture([{ provider: "fixture", id: "model-d" }])
    // Make just this test's cache file unwritable without platform-specific chmod semantics.
    rmSync(fixture.cacheFile)
    mkdirSync(fixture.cacheFile)
    expect((await fixture.resolve("subagent")).categoryModel?.modelID).toBe("model-d")
    expect(fixture.calls.n).toBe(1)
    expect(readProviderModelsCache()?.models.fixture).not.toContainEqual({ id: "model-d" })
  })
})
