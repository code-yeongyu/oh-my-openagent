// given / when / then
import { describe, expect, test } from "bun:test"
import {
  createHermesImageGenService,
  HERMES_IMAGE_PROVIDERS,
  resolveHermesImageRoute,
  type HermesHttpFetcher,
  type HermesHttpRequest,
} from "../src/features/hermes-image-gen.ts"
import {
  createHermesVideoGenService,
  hermesVideoCapabilityRefusal,
  HERMES_VIDEO_PROVIDERS,
} from "../src/features/hermes-video-gen.ts"
import {
  checkHermesExtractTarget,
  createHermesWebSearchService,
  hermesBackoffMs,
  HERMES_WEB_PROVIDERS,
  mergeHermesSearchResults,
  selectHermesWebProvider,
} from "../src/features/hermes-web-search.ts"
import { createHermesBrowserCloudService } from "../src/features/hermes-browser-cloud.ts"
import {
  checkHermesCdpEndpoint,
  createHermesBrowserSupervisorService,
  redactHermesCdpResult,
  scanCodeUrls,
} from "../src/features/hermes-browser-supervisor.ts"
import type { CdpSession, CdpTransport } from "../src/features/browser-bridge.ts"
import {
  confineWorkdir,
  createHermesTerminalBackendsService,
  dockerMountRefused,
  dockerRunArgv,
  sshRunArgv,
  type HermesTerminalRunner,
} from "../src/features/hermes-terminal-backends.ts"
import {
  buildHermesExecuteCodeEnv,
  classifyHermesCellForLifecycleGuard,
  createHermesExecuteCodeService,
  handleHermesSandboxRpc,
  hermesHeadTail,
  type HermesCodeKernelRunner,
  type HermesKernelHandle,
} from "../src/features/hermes-execute-code.ts"
import {
  createHermesComputerUseService,
  hermesComputerDoctorVerdict,
  normalizeHermesCoordinate,
  resolveHermesPress,
  selectHermesComputerProvider,
  validateHermesComputerStep,
  type HermesUiElement,
} from "../src/features/hermes-computer-use.ts"
import type { ComputerAction, ComputerEnginePort } from "../src/features/computer-use.ts"
import {
  chunkHermesTtsText,
  createHermesSpeechService,
  createHermesSpeechVoiceDeps,
  elevenlabsErrorDetail,
  hermesWakeGateAllows,
  isHermesHallucinatedTranscript,
  normalizeHermesSpokenText,
  planHermesSttChunks,
  repairHermesAudioExt,
  resolveHermesLiveEngine,
  sniffHermesAudioContainer,
  substituteHermesCommandPlaceholders,
} from "../src/features/hermes-speech.ts"
import {
  admitHermesMcpTools,
  classifyHermesMcpError,
  createHermesMcpClientService,
  parseHermesMcpServerConfig,
  type HermesMcpStdioHandle,
  type HermesMcpStdioRunner,
} from "../src/features/hermes-mcp-client.ts"
import { createHermesWebMediaHandlers } from "../src/features/hermes-tools-web-media.ts"
import { createHermesDesktopHandlers } from "../src/features/hermes-tools-desktop.ts"
import { createHermesTerminalHandlers } from "../src/features/hermes-tools-terminal.ts"
import { createHermesDelegationHandlers } from "../src/features/hermes-tools-delegation.ts"
import { createHermesImageGenFeature } from "../src/features/hermes-image-gen.ts"
import { createHermesMcpClientFeature } from "../src/features/hermes-mcp-client.ts"
import type { FeatureContext } from "../src/kernel/micro-feature.ts"

const SENTINEL = "SENTINEL_W9_SECRET_7c41d9ab"
const collected: string[] = []
function expectNoSentinel(value: unknown): void {
  const text = JSON.stringify(value)
  collected.push(text)
  expect(text.includes(SENTINEL)).toBe(false)
}

interface RecordedCall {
  url: string
  method: string
  headers: Record<string, string>
  body?: unknown
}

function countingFetcher(handler: (call: RecordedCall, n: number) => { status: number; json?: unknown; text?: string; headers?: Record<string, string> }): { fetcher: HermesHttpFetcher; calls: RecordedCall[] } {
  const calls: RecordedCall[] = []
  const fetcher: HermesHttpFetcher = async (req: HermesHttpRequest) => {
    const call: RecordedCall = { url: req.url, method: req.method, headers: req.headers, body: req.body }
    calls.push(call)
    return handler(call, calls.length)
  }
  return { fetcher, calls }
}

const resolveAll = async (_ref: string) => SENTINEL
const resolveNone = async (_ref: string) => ({ ok: false as const })

function jsonResponse(json: unknown, status = 200) {
  return { status, json }
}

// ---------------------------------------------------------------------------
// Image generation (8 providers)
// ---------------------------------------------------------------------------

describe("hermes-image-gen", () => {
  test("registers exactly the 8 Hermes providers with plugin env names", () => {
    expect(HERMES_IMAGE_PROVIDERS.map((r) => r.name)).toEqual(["deepinfra", "fal", "krea", "meta-ai", "openai", "openai-codex", "openrouter", "xai"])
    expect(HERMES_IMAGE_PROVIDERS.find((r) => r.name === "fal")?.envName).toBe("FAL_KEY")
    expect(HERMES_IMAGE_PROVIDERS.find((r) => r.name === "meta-ai")?.envName).toBe("META_MODEL_API_KEY")
  })

  test("openai: tier virtual id maps to quality, sizes map, secret only in auth header", async () => {
    const { fetcher, calls } = countingFetcher(() => jsonResponse({ data: [{ b64_json: "AAA" }] }))
    const service = createHermesImageGenService({ fetcher, resolveSecret: resolveAll })
    const result = await service.generate({ prompt: "a red square", provider: "openai", model: "gpt-image-2-low", aspect_ratio: "portrait" })
    expect(result.success).toBe(true)
    expect(result.image?.b64_json).toBe("AAA")
    expect(calls[0]?.url).toBe("https://api.openai.com/v1/images/generations")
    const body = calls[0]?.body as Record<string, unknown>
    expect(body["model"]).toBe("gpt-image-2")
    expect(body["quality"]).toBe("low")
    expect(body["size"]).toBe("1024x1536")
    expect(calls[0]?.headers["Authorization"]).toBe(`Bearer ${SENTINEL}`)
    expect(calls[0]?.url.includes(SENTINEL)).toBe(false)
    expectNoSentinel(result)
  })

  test("deepinfra: live catalog discovery picks first image model, empty catalog refuses", async () => {
    const { fetcher, calls } = countingFetcher((call) =>
      call.url.includes("/models") ? jsonResponse({ data: [{ id: "flux/img", tags: ["image-gen"] }, { id: "other" }] }) : jsonResponse({ data: [{ url: "https://cdn.example/x.png" }] }),
    )
    const service = createHermesImageGenService({ fetcher, resolveSecret: resolveAll })
    const result = await service.generate({ prompt: "hi", provider: "deepinfra" })
    expect(result.success).toBe(true)
    expect((calls[1]?.body as Record<string, unknown>)["model"]).toBe("flux/img")

    const empty = countingFetcher(() => jsonResponse({ data: [] }))
    const emptyService = createHermesImageGenService({ fetcher: empty.fetcher, resolveSecret: resolveAll })
    const refused = await emptyService.generate({ prompt: "hi", provider: "deepinfra" })
    expect(refused.success).toBe(false)
    expect(refused.code).toBe("image_provider_catalog_empty")
  })

  test("fal queue: submit then poll, pinned upscale=false cannot be overridden", async () => {
    const { fetcher, calls } = countingFetcher((call, n) =>
      call.method === "POST" && n === 1 ? jsonResponse({ request_id: "r1" }) : jsonResponse({ status: "COMPLETED", images: [{ url: "https://cdn.example/f.png" }] }),
    )
    const service = createHermesImageGenService({ fetcher, resolveSecret: resolveAll })
    const result = await service.generate({ prompt: "hi", provider: "fal", model: "flux-2-klein", upscale: true })
    expect(result.success).toBe(true)
    expect(result.image?.url).toBe("https://cdn.example/f.png")
    expect(calls[0]?.url).toBe("https://queue.fal.run/flux-2-klein")
    const body = calls[0]?.body as Record<string, unknown>
    expect(body["upscale"]).toBe(false)
    expect(body["image_size"]).toEqual({ width: 1536, height: 1024 })
    expect(calls[1]?.url).toContain("/requests/r1")
  })

  test("krea async job: submit, poll /jobs/{id}, url normalized", async () => {
    const { fetcher, calls } = countingFetcher((_call, n) => (n === 1 ? jsonResponse({ job_id: "j1" }) : jsonResponse({ status: "completed", url: "https://cdn.example/k.png" })))
    const service = createHermesImageGenService({ fetcher, resolveSecret: resolveAll })
    const result = await service.generate({ prompt: "hi", provider: "krea" })
    expect(result.success).toBe(true)
    expect(result.image?.url).toBe("https://cdn.example/k.png")
    expect(calls[1]?.url).toBe("https://api.krea.ai/jobs/j1")
  })

  test("meta-ai, openai-codex, openrouter dedicated+chat, xai edit all shape correctly", async () => {
    const cases: Array<{ provider: string; args: Record<string, unknown>; expectUrl: string; expectPath: string }> = [
      { provider: "meta-ai", args: { prompt: "p" }, expectUrl: "https://api.meta.ai/v1/images/generations", expectPath: "/images/generations" },
      { provider: "openai-codex", args: { prompt: "p" }, expectUrl: "https://chatgpt.com/backend-api/codex/images/generations", expectPath: "/images/generations" },
      { provider: "openrouter", args: { prompt: "p" }, expectUrl: "https://openrouter.ai/api/v1/images/generations", expectPath: "/images/generations" },
      { provider: "xai", args: { prompt: "p", image_url: "https://cdn.example/in.png" }, expectUrl: "https://api.x.ai/v1/images/edits", expectPath: "/images/edits" },
    ]
    for (const c of cases) {
      const { fetcher, calls } = countingFetcher(() => jsonResponse({ data: [{ url: "https://cdn.example/out.png" }] }))
      const service = createHermesImageGenService({ fetcher, resolveSecret: resolveAll })
      const result = await service.generate({ ...c.args, provider: c.provider })
      expect(result.success).toBe(true)
      expect(calls[0]?.url).toBe(c.expectUrl)
      expectNoSentinel(result)
    }
    const chat = countingFetcher(() => jsonResponse({ choices: [{ message: { images: [{ image_url: { url: "https://cdn.example/chat.png" } }] } }] }))
    const chatService = createHermesImageGenService({ fetcher: chat.fetcher, resolveSecret: resolveAll })
    const chatResult = await chatService.generate({ prompt: "p", provider: "openrouter", surface: "chat" })
    expect(chatResult.image?.url).toBe("https://cdn.example/chat.png")
    expect(chat.calls[0]?.url).toContain("/chat/completions")
    const chatBody = chat.calls[0]?.body as Record<string, unknown>
    expect(chatBody["modalities"]).toEqual(["image", "text"])
  })

  test("missing resolver refuses by exact credential ref and never calls the fetcher", async () => {
    const { fetcher, calls } = countingFetcher(() => jsonResponse({}))
    const service = createHermesImageGenService({ fetcher })
    const result = await service.generate({ prompt: "p", provider: "openai" })
    expect(result.code).toBe("missing_credential_ref")
    expect(result.missingRef).toBe("env:OPENAI_API_KEY")
    expect(calls.length).toBe(0)
  })

  test("managed nous routing: model id decides fal gateway, strict no direct fallback", async () => {
    expect(resolveHermesImageRoute("nous", "flux-2-klein")).toEqual({ route: "managed-fal", provider: "fal" })
    expect(resolveHermesImageRoute("nous", "krea-2-medium")).toEqual({ route: "managed-krea", provider: "krea" })
    expect(resolveHermesImageRoute("nous", "something-else")).toEqual({ route: "managed-portal", provider: "openrouter" })
    const { fetcher, calls } = countingFetcher(() => jsonResponse({ data: [{ url: "https://cdn.example/m.png" }] }))
    const service = createHermesImageGenService({ fetcher, resolveSecret: resolveAll, managedFalBaseUrl: "https://gateway.example/fal" })
    const result = await service.generate({ prompt: "p", provider: "nous", model: "flux-2-klein" })
    expect(result.success).toBe(true)
    expect(calls[0]?.url.startsWith("https://gateway.example/fal/")).toBe(true)
    const strict = createHermesImageGenService({ fetcher: countingFetcher(() => jsonResponse({})).fetcher })
    const refused = await strict.generate({ prompt: "p", provider: "nous", model: "flux-2-klein" })
    expect((refused as { code?: string }).code).toBe("missing_credential_ref")
    expect(refused.missingRef).toBe("env:NOUS_MANAGED_TOKEN")
  })
})

// ---------------------------------------------------------------------------
// Video generation (4 providers)
// ---------------------------------------------------------------------------

describe("hermes-video-gen", () => {
  test("registers exactly 4 providers", () => {
    expect(HERMES_VIDEO_PROVIDERS.map((r) => r.name)).toEqual(["deepinfra", "fal", "openrouter", "xai"])
  })

  test("openrouter: async create -> poll -> content url", async () => {
    const { fetcher, calls } = countingFetcher((_c, n) => (n === 1 ? jsonResponse({ id: "v1" }) : jsonResponse({ status: "completed", url: "https://cdn.example/v.mp4" })))
    const service = createHermesVideoGenService({ fetcher, resolveSecret: resolveAll })
    const result = await service.generate({ prompt: "waves", provider: "openrouter" })
    expect(result.success).toBe(true)
    expect(result.video?.url).toBe("https://cdn.example/v.mp4")
    expect(calls[0]?.url).toBe("https://openrouter.ai/api/v1/videos")
    expect(calls[1]?.url).toBe("https://openrouter.ai/api/v1/videos/v1")
    expectNoSentinel(result)
  })

  test("fal family routing + unknown family refusal", async () => {
    const { fetcher, calls } = countingFetcher((_c, n) => (n === 1 ? jsonResponse({ request_id: "r9" }) : jsonResponse({ status: "COMPLETED", video: { url: "https://cdn.example/f.mp4" } })))
    const service = createHermesVideoGenService({ fetcher, resolveSecret: resolveAll })
    const ok = await service.generate({ prompt: "p", provider: "fal", model: "pixverse-v6" })
    expect(ok.success).toBe(true)
    expect(calls[0]?.url).toContain("pixverse/v6/text-to-video")
    const bad = await service.generate({ prompt: "p", provider: "fal", model: "nope-family" })
    expect(bad.code).toBe("video_provider_model_unknown")
  })

  test("deepinfra live catalog + xai generate with public_url", async () => {
    const di = countingFetcher((call, n) => {
      if (call.url.includes("/models")) return jsonResponse({ data: [{ id: "wan/video-1" }] })
      return n <= 2 ? jsonResponse({ id: "job1" }) : jsonResponse({ status: "completed", url: "https://cdn.example/d.mp4" })
    })
    const diService = createHermesVideoGenService({ fetcher: di.fetcher, resolveSecret: resolveAll })
    const diResult = await diService.generate({ prompt: "p", provider: "deepinfra" })
    expect(diResult.success).toBe(true)
    expect(diResult.model).toBe("wan/video-1")

    const xai = countingFetcher((_c, n) => (n === 1 ? jsonResponse({ request_id: "x1" }) : jsonResponse({ status: "completed", video: { url: "https://files-cdn.example/v.mp4" } })))
    const xaiService = createHermesVideoGenService({ fetcher: xai.fetcher, resolveSecret: resolveAll })
    const xaiResult = await xaiService.generate({ prompt: "p", provider: "xai" })
    expect(xaiResult.success).toBe(true)
    expect(xaiResult.public_url).toBe("https://files-cdn.example/v.mp4")
  })

  test("capability gating refuses undeclared media params instead of dropping them", async () => {
    const caps = HERMES_VIDEO_PROVIDERS.find((r) => r.name === "deepinfra")!.capabilities
    const refusalResult = hermesVideoCapabilityRefusal(caps, { audio_url: "https://cdn.example/a.mp3" })
    expect(refusalResult?.code).toBe("video_capability_refused")
    expect(refusalResult?.field).toBe("audio_url")
    const { fetcher, calls } = countingFetcher(() => jsonResponse({}))
    const service = createHermesVideoGenService({ fetcher, resolveSecret: resolveAll })
    const result = await service.generate({ prompt: "p", provider: "deepinfra", audio_url: "https://cdn.example/a.mp3" })
    expect(result.code).toBe("video_capability_refused")
    expect(calls.length).toBe(0)
  })

  test("xai edit/extend workers: public URL floor + poll", async () => {
    const { fetcher, calls } = countingFetcher((_c, n) => (n === 1 ? jsonResponse({ request_id: "e1" }) : jsonResponse({ status: "completed", video: { url: "https://files-cdn.example/out.mp4" } })))
    const service = createHermesVideoGenService({ fetcher, resolveSecret: resolveAll })
    const edited = await service.edit({ prompt: "fix", video_url: "https://cdn.example/in.mp4" })
    expect(edited.success).toBe(true)
    expect(calls[0]?.url).toBe("https://api.x.ai/v1/videos/edits")
    const local = await service.extend({ prompt: "more", video_url: "http://127.0.0.1/in.mp4", duration: 99 })
    expect(local.code).toBe("xai_video_url_refused")
    expect(calls.length).toBe(2)
  })
})

// ---------------------------------------------------------------------------
// Web search / extract (11 + keyless)
// ---------------------------------------------------------------------------

describe("hermes-web-search", () => {
  test("registers 11 providers with the measured capability split", () => {
    expect(HERMES_WEB_PROVIDERS.length).toBe(11)
    expect(HERMES_WEB_PROVIDERS.filter((r) => r.supportsExtract).map((r) => r.name)).toEqual(["exa", "firecrawl", "keenable", "parallel", "perplexity", "tavily"])
    expect(HERMES_WEB_PROVIDERS.find((r) => r.name === "brave-free")?.envName).toBe("BRAVE_SEARCH_API_KEY")
  })

  test("brave-free search shapes request and normalizes rows", async () => {
    const { fetcher, calls } = countingFetcher(() => jsonResponse({ web: { results: [{ title: "T", url: "https://ex.example/1", description: "D", position: 1 }] } }))
    const service = createHermesWebSearchService({ fetcher, resolveSecret: resolveAll })
    const result = await service.search({ query: "hermes agent", provider: "brave-free", limit: 5 })
    expect(result.success).toBe(true)
    if (result.success && "data" in result) expect((result.data as unknown as { web: Array<{ url: string }> }).web[0]?.url).toBe("https://ex.example/1")
    expect(calls[0]?.url).toContain("api.search.brave.com")
    expect(calls[0]?.headers["X-Subscription-Token"]).toBe(SENTINEL)
    expect(calls[0]?.url.includes(SENTINEL)).toBe(false)
    expectNoSentinel(result)
  })

  test("keyed providers spot-checked: exa, firecrawl, keenable, parallel, perplexity, tavily, xai", async () => {
    const shapes: Array<{ provider: string; path: string; payload: unknown }> = [
      { provider: "exa", path: "/search", payload: { results: [{ title: "E", url: "https://e.example/1", text: "x" }] } },
      { provider: "firecrawl", path: "/v2/search", payload: { data: { web: [{ title: "F", url: "https://f.example/1", description: "d" }] } } },
      { provider: "keenable", path: "/search", payload: { results: [{ title: "K", url: "https://k.example/1", snippet: "s" }] } },
      { provider: "parallel", path: "search", payload: { results: [{ title: "P", url: "https://p.example/1", excerpt: "e" }] } },
      { provider: "perplexity", path: "/search", payload: { results: [{ title: "PP", url: "https://pp.example/1" }] } },
      { provider: "tavily", path: "/search", payload: { results: [{ title: "T", url: "https://t.example/1", content: "c" }] } },
    ]
    for (const shape of shapes) {
      const { fetcher, calls } = countingFetcher(() => jsonResponse(shape.payload))
      const service = createHermesWebSearchService({ fetcher, resolveSecret: resolveAll })
      const result = await service.search({ query: "q", provider: shape.provider })
      expect(result.success).toBe(true)
      expect(calls[0]?.url).toContain(shape.path)
      expectNoSentinel(result)
    }
    const xai = countingFetcher(() => jsonResponse({ output_text: JSON.stringify({ results: [{ title: "X", url: "https://x.example/1", description: "dx" }] }) }))
    const xaiService = createHermesWebSearchService({ fetcher: xai.fetcher, resolveSecret: resolveAll })
    const xaiResult = await xaiService.search({ query: "q", provider: "xai" })
    expect(xaiResult.success).toBe(true)
    expect(xai.calls[0]?.url).toContain("/responses")
    const conflict = await xaiService.search({ query: "q", provider: "xai", allowed_domains: ["a.example"], excluded_domains: ["b.example"] })
    expect(conflict.success).toBe(false)
  })

  test("ddgs keyless needs no resolver and parses the html endpoint", async () => {
    const html = '<a class="result__a" href="https://ddg.example/1">First</a><a class="result__snippet">Snippet one</a>'
    const { fetcher, calls } = countingFetcher(() => ({ status: 200, text: html }))
    const service = createHermesWebSearchService({ fetcher })
    const result = await service.search({ query: "q", provider: "ddgs" })
    expect(result.success).toBe(true)
    if (result.success && "data" in result) {
      const web = (result.data as unknown as { web: Array<{ title: string; description: string }> }).web
      expect(web[0]?.title).toBe("First")
      expect(web[0]?.description).toBe("Snippet one")
    }
    expect(calls[0]?.headers["Authorization"]).toBeUndefined()
  })

  test("exa uncredentialed falls to keyless MCP tools/call, strictly last", async () => {
    const { fetcher, calls } = countingFetcher(() => jsonResponse({ result: { structuredContent: { results: [{ title: "K", url: "https://k.example/9" }] } } }))
    const service = createHermesWebSearchService({ fetcher, resolveSecret: resolveNone })
    const result = await service.search({ query: "q", provider: "exa" })
    expect(result.success).toBe(true)
    expect(calls[0]?.url).toBe("https://mcp.exa.ai/mcp")
    expect((calls[0]?.body as Record<string, unknown>)["method"]).toBe("tools/call")
  })

  test("tavily keyless only when explicitly opted in", async () => {
    const { fetcher, calls } = countingFetcher(() => jsonResponse({ results: [{ title: "T", url: "https://t.example/1" }] }))
    const optedOut = createHermesWebSearchService({ fetcher, resolveSecret: resolveNone })
    const refused = await optedOut.search({ query: "q", provider: "tavily" })
    expect(refused.success).toBe(false)
    expect((refused as { code?: string }).code).toBe("missing_credential_ref")
    const optedIn = createHermesWebSearchService({ fetcher, resolveSecret: resolveNone, tavilyKeylessOptIn: true })
    const ok = await optedIn.search({ query: "q", provider: "tavily" })
    expect(ok.success).toBe(true)
    expect(calls.at(-1)?.headers["X-Tavily-Access-Mode"]).toBe("keyless")
  })

  test("searxng uses configured instance URL; openai-native declares but never executes", async () => {
    const sx = countingFetcher(() => jsonResponse({ results: [{ title: "S", url: "https://s.example/1", content: "c" }] }))
    const sxService = createHermesWebSearchService({ fetcher: sx.fetcher, providerUrls: { searxng: "https://search.example.org" } })
    const sxResult = await sxService.search({ query: "q", provider: "searxng" })
    expect(sxResult.success).toBe(true)
    expect(sx.calls[0]?.url).toBe("https://search.example.org/search?format=json&q=q")

    const native = countingFetcher(() => jsonResponse({}))
    const nativeService = createHermesWebSearchService({ fetcher: native.fetcher, resolveSecret: resolveAll })
    const nativeResult = await nativeService.search({ query: "q", provider: "openai-native" })
    expect(nativeResult.success).toBe(true)
    if (nativeResult.success && "nativeSearch" in nativeResult) {
      expect(nativeResult.nativeSearch).toEqual({ type: "web_search" })
      expect(nativeResult.executed).toBe(false)
    }
    expect(native.calls.length).toBe(0)
    const noCred = createHermesWebSearchService({ fetcher: native.fetcher, resolveSecret: resolveNone })
    const refused = await noCred.search({ query: "q", provider: "openai-native" })
    expect((refused as { code?: string }).code).toBe("missing_credential_ref")
  })

  test("merge dedupes by url and ranks deterministically; selection precedence and backoff are pure", () => {
    const merged = mergeHermesSearchResults([
      [{ title: "A", url: "https://a.example", description: "", position: 1 }],
      [
        { title: "A2", url: "https://a.example", description: "desc", position: 2 },
        { title: "B", url: "https://b.example", description: "", position: 1 },
      ],
    ])
    expect(merged.length).toBe(2)
    expect(merged[0]?.description).toBe("desc")
    expect(merged[0]?.position).toBe(1)
    expect(selectHermesWebProvider({ capability: "search", searchBackend: "exa", credentialed: ["tavily"] })).toEqual({ provider: "exa", tier: "configured" })
    expect(selectHermesWebProvider({ capability: "extract", credentialed: [] })).toEqual({ provider: "exa", tier: "keyless" })
    expect(selectHermesWebProvider({ capability: "search", backend: "brave-free", credentialed: [] })).toEqual({ provider: "brave-free", tier: "configured" })
    expect(hermesBackoffMs(0)).toBe(250)
    expect(hermesBackoffMs(2)).toBe(1000)
    expect(hermesBackoffMs(0, { retryAfterMs: 4200 })).toBe(4200)
  })

  test("extract SSRF floors: metadata unconditional, private, loopback, secret query", async () => {
    const floorCode = (v: ReturnType<typeof checkHermesExtractTarget>): string => (v.ok ? "" : v.code)
    expect(floorCode(checkHermesExtractTarget("http://169.254.169.254/latest/meta-data"))).toBe("extract_metadata_refused")
    expect(floorCode(checkHermesExtractTarget("http://metadata.google.internal/compute"))).toBe("extract_metadata_refused")
    expect(floorCode(checkHermesExtractTarget("http://10.1.2.3/x"))).toBe("extract_private_refused")
    expect(floorCode(checkHermesExtractTarget("http://192.168.1.9/x"))).toBe("extract_private_refused")
    expect(floorCode(checkHermesExtractTarget("http://localhost:3000/x"))).toBe("extract_loopback_refused")
    expect(checkHermesExtractTarget("http://localhost:3000/x", { allowLoopback: true }).ok).toBe(true)
    expect(floorCode(checkHermesExtractTarget("https://example.com/x?token=abc"))).toBe("extract_secret_url_refused")
    expect(floorCode(checkHermesExtractTarget("https://user:pass@example.com/x"))).toBe("extract_secret_url_refused")

    const { fetcher, calls } = countingFetcher(() => jsonResponse({ data: { markdown: "# Hi", url: "https://example.com" } }))
    const service = createHermesWebSearchService({ fetcher, resolveSecret: resolveAll })
    const refused = await service.extract({ urls: ["http://169.254.169.254/"] })
    expect(refused.success).toBe(false)
    expect(calls.length).toBe(0)
    const ok = await service.extract({ urls: ["https://example.com/page"] })
    expect(ok.success).toBe(true)
    if (ok.success && "results" in ok) expect((ok.results as unknown as Array<Record<string, unknown>>)[0]?.["content"]).toBe("# Hi")
  })

  test("x_search delegates to the xai provider with handle filters", async () => {
    const { fetcher } = countingFetcher(() => jsonResponse({ output_text: JSON.stringify({ results: [] }) }))
    const service = createHermesWebSearchService({ fetcher, resolveSecret: resolveAll })
    const result = await service.xSearch({ query: "q", allowed_x_handles: ["a"] })
    expect(result.success).toBe(true)
    const conflict = await service.xSearch({ query: "q", allowed_x_handles: ["a"], excluded_x_handles: ["b"] })
    expect(conflict.success).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// Browser cloud (3 providers)
// ---------------------------------------------------------------------------

describe("hermes-browser-cloud", () => {
  test("browserbase 402 drops keepAlive then succeeds; 21600s clamp", async () => {
    const { fetcher, calls } = countingFetcher((_c, n) => (n === 1 ? { status: 402, json: {} } : jsonResponse({ id: "sess-1", cdp_url: "wss://cdp.example/1", features: ["navigate", "screenshot"] })))
    const service = createHermesBrowserCloudService({ fetcher, resolveSecret: resolveAll })
    const created = await service.createSession({ provider: "browserbase", task_id: "t1", timeout: 999999 })
    expect(created.success).toBe(true)
    expect(created.session?.bb_session_id).toBe("sess-1")
    expect((calls[0]?.body as Record<string, unknown>)["timeout"]).toBe(21600)
    expect((calls[1]?.body as Record<string, unknown>)["keepAlive"]).toBe(false)
    expectNoSentinel(created)
  })

  test("browser-use managed gateway retries 409 with the same idempotency key", async () => {
    const { fetcher, calls } = countingFetcher((_c, n) => (n === 1 ? { status: 409, json: {} } : jsonResponse({ id: "bu-1", cdp_url: "wss://cdp.example/bu" })))
    const service = createHermesBrowserCloudService({ fetcher, resolveSecret: resolveAll, managedGatewayUrl: "https://gateway.example", browserUseViaGateway: true })
    const created = await service.createSession({ provider: "browser-use", task_id: "t2" })
    expect(created.success).toBe(true)
    expect(calls[0]?.url).toBe("https://gateway.example/sessions")
    expect(calls[0]?.headers["Idempotency-Key"]).toBe(calls[1]?.headers["Idempotency-Key"])
  })

  test("firecrawl create + DELETE release + navigate via injected cdpSend; degraded screenshot refuses", async () => {
    const { fetcher, calls } = countingFetcher((call) => (call.method === "DELETE" ? { status: 200, json: {} } : jsonResponse({ data: { id: "fc-1", cdp_url: "wss://cdp.example/fc", features: ["navigate"] } })))
    const cdpCalls: Array<{ url: string; method: string }> = []
    const service = createHermesBrowserCloudService({
      fetcher,
      resolveSecret: resolveAll,
      cdpSend: async (url, method) => {
        cdpCalls.push({ url, method })
        return { frameId: "f1" }
      },
    })
    const created = await service.createSession({ provider: "firecrawl", task_id: "t3" })
    expect(created.success).toBe(true)
    expect(calls[0]?.url).toBe("https://api.firecrawl.dev/v2/browser")
    const nav = await service.navigate({ task_id: "t3", url: "https://example.com" })
    expect(nav["ok"]).toBe(true)
    expect(cdpCalls[0]?.method).toBe("Page.navigate")
    const shot = await service.screenshot({ task_id: "t3" })
    expect(shot["ok"]).toBe(false)
    expect(shot["code"]).toBe("browser_cloud_capability_degraded")
    const closed = await service.closeSession({ task_id: "t3" })
    expect(closed.success).toBe(true)
    expect(calls.at(-1)?.method).toBe("DELETE")

    const noCdp = createHermesBrowserCloudService({ fetcher: countingFetcher(() => jsonResponse({ data: { id: "x", cdp_url: "wss://x" } })).fetcher, resolveSecret: resolveAll })
    await noCdp.createSession({ provider: "firecrawl", task_id: "t4", ttl: 60 })
    const missing = await noCdp.navigate({ task_id: "t4", url: "https://example.com" })
    expect(missing["code"]).toBe("hermes_browser_cdp_transport_missing")
  })
})

// ---------------------------------------------------------------------------
// Browser supervisor over the HAVE bridge transport shape
// ---------------------------------------------------------------------------

function stubTransport(behavior?: (method: string, params: Record<string, unknown>) => unknown): { transport: CdpTransport; sends: Array<{ method: string; params: Record<string, unknown> }>; connects: string[] } {
  const sends: Array<{ method: string; params: Record<string, unknown> }> = []
  const connects: string[] = []
  const session: CdpSession = {
    send: async (method, params = {}) => {
      sends.push({ method, params })
      if (behavior !== undefined) return behavior(method, params)
      if (method === "Runtime.evaluate") return { result: { value: { ok: true } } }
      if (method === "Page.captureScreenshot") return { data: "AAAA" }
      return {}
    },
    close: () => undefined,
  }
  const transport: CdpTransport = {
    fetchJson: async () => ({}),
    connect: async (wsUrl: string) => {
      connects.push(wsUrl)
      return session
    },
  }
  return { transport, sends, connects }
}

describe("hermes-browser-supervisor", () => {
  test("non-loopback CDP endpoint refused before any connect; loopback attaches", async () => {
    expect(checkHermesCdpEndpoint("wss://192.168.1.5:9222/devtools").ok).toBe(false)
    expect(checkHermesCdpEndpoint("ws://127.0.0.1:9222/devtools").ok).toBe(true)
    const stub = stubTransport()
    const service = createHermesBrowserSupervisorService({ transport: stub.transport })
    const refused = await service.attach({ task_id: "a", endpoint: "wss://203.0.113.9:9222/devtools" })
    expect(refused.ok).toBe(false)
    if (!refused.ok) expect(refused.code).toBe("hermes_browser_cdp_non_loopback_refused")
    expect(stub.connects.length).toBe(0)
    const attached = await service.attach({ task_id: "a", endpoint: "ws://127.0.0.1:9222/devtools" })
    expect(attached.ok).toBe(true)
  })

  test("dialog state machine names candidates when ambiguous", async () => {
    const stub = stubTransport()
    const service = createHermesBrowserSupervisorService({ transport: stub.transport })
    await service.attach({ task_id: "a", endpoint: "ws://127.0.0.1:9222/x" })
    service.onDialogEvent({ task_id: "a", targetId: "t1", type: "confirm", message: "Sure?" })
    service.onDialogEvent({ task_id: "a", targetId: "t1", type: "alert", message: "Hi" })
    const ambiguous = await service.browserDialog({ task_id: "a", action: "accept" })
    expect(ambiguous.ok).toBe(false)
    if (!ambiguous.ok) {
      expect(ambiguous.code).toBe("hermes_browser_dialog_ambiguous")
      expect(ambiguous.candidates).toEqual(["dialog-1", "dialog-2"])
    }
    const picked = await service.browserDialog({ task_id: "a", action: "accept", dialog_id: "dialog-2" })
    expect(picked.ok).toBe(true)
    expect(stub.sends.at(-1)?.method).toBe("Page.handleJavaScriptDialog")
  })

  test("browser_cdp redacts secret-shaped result fields and guards private expression targets", async () => {
    const stub = stubTransport(() => ({ result: { value: "ok" }, password: SENTINEL, nested: { token: SENTINEL } }))
    const service = createHermesBrowserSupervisorService({ transport: stub.transport })
    await service.attach({ task_id: "a", endpoint: "ws://127.0.0.1:9222/x" })
    const result = await service.browserCdp({ task_id: "a", method: "Runtime.evaluate", params: { expression: "1+1" } })
    expect(result.ok).toBe(true)
    expectNoSentinel(result)
    if (result.ok) expect((result["result"] as Record<string, unknown>)["password"]).toBe("[redacted]")
    expect(redactHermesCdpResult({ api_key: SENTINEL })).toEqual({ api_key: "[redacted]" })
    const guarded = await service.browserCdp({ task_id: "a", method: "Runtime.evaluate", params: { expression: "fetch('http://10.0.0.5/admin')" } })
    expect(guarded.ok).toBe(false)
  })

  test("vault: list is metadata-only, wrong origin refuses, fill injects over CDP and never echoes", async () => {
    const stub = stubTransport()
    const service = createHermesBrowserSupervisorService({
      transport: stub.transport,
      resolveSecret: async (ref) => (ref === "env:VAULT_PW" ? SENTINEL : { ok: false as const }),
      vaultEntries: [{ handle: "h1", kind: "login", identifier: "u@example.com", origin: "https://example.com", secretRef: "env:VAULT_PW" }],
    })
    await service.attach({ task_id: "a", endpoint: "ws://127.0.0.1:9222/x" })
    const list = service.vaultList()
    expectNoSentinel(list)
    expect(JSON.stringify(list).includes("secretRef")).toBe(false)
    const wrongOrigin = await service.browserVault({ task_id: "a", action: "fill", handle: "h1", origin: "https://evil.example" })
    expect(wrongOrigin.ok).toBe(false)
    const filled = await service.browserVault({ task_id: "a", action: "fill", handle: "h1", origin: "https://example.com" })
    expect(filled.ok).toBe(true)
    if (filled.ok) {
      expect(filled["success"]).toBe(true)
      expect(filled["filled_fields"]).toEqual(["password"])
      expect(filled["origin"]).toBe("https://example.com")
    }
    expectNoSentinel(filled)
    // The secret travelled only over the CDP channel to the bound origin page.
    const expr = String(stub.sends.at(-1)?.params["expression"] ?? "")
    expect(expr.includes(SENTINEL)).toBe(true)
    expect(expr.includes("https://example.com")).toBe(true)
    collected.push(expr)
  })

  test("browser_exec pre-scans URL literals; screenshot brings tab to front first", async () => {
    expect(scanCodeUrls("go('https://example.com/x')")).toEqual(["https://example.com/x"])
    const stub = stubTransport()
    const service = createHermesBrowserSupervisorService({ transport: stub.transport })
    const missing = await service.browserExec({ code: "print(1)" })
    expect(missing.ok).toBe(false)
    if (!missing.ok) expect(missing.code).toBe("hermes_browser_harness_missing")
    const withHarness = createHermesBrowserSupervisorService({
      transport: stub.transport,
      harnessExec: async (req) => ({ ran: req.code.length }),
    })
    const guarded = await withHarness.browserExec({ code: "open('http://169.254.169.254/latest')" })
    expect(guarded.ok).toBe(false)
    const ran = await withHarness.browserExec({ code: "open('https://example.com')" })
    expect(ran.ok).toBe(true)
    await withHarness.attach({ task_id: "default", endpoint: "ws://127.0.0.1:9222/x" })
    const shot = await withHarness.captureScreenshot({ task_id: "default" })
    expect(shot.ok).toBe(true)
    expect(stub.sends[0]?.method).toBe("Page.bringToFront")
  })
})

// ---------------------------------------------------------------------------
// Terminal backends
// ---------------------------------------------------------------------------

function stubRunner(): { runner: HermesTerminalRunner; spawns: Array<{ argv: string[]; env: Record<string, string>; cwd?: string; backend: string }>; kills: number[]; writes: string[] } {
  const spawns: Array<{ argv: string[]; env: Record<string, string>; cwd?: string; backend: string }> = []
  const kills: number[] = []
  const writes: string[] = []
  const runner: HermesTerminalRunner = {
    spawn: (argv, opts) => {
      spawns.push({ argv: [...argv], env: opts.env, cwd: opts.cwd, backend: opts.backend })
      return {
        pid: 4242,
        read: async () => ({ stdout: "hello\n", stderr: "", exitCode: 0 }),
        write: (data: string) => {
          writes.push(data)
        },
        kill: () => {
          kills.push(4242)
        },
        wait: async () => ({ exitCode: 0 }),
      }
    },
  }
  return { runner, spawns, kills, writes }
}

describe("hermes-terminal-backends", () => {
  test("docker/ssh argv shaping is argv-only with hardening flags", () => {
    const docker = dockerRunArgv({ image: "img:1", argv: ["echo", "hi"], bindCwd: "/ws" })
    expect(docker.slice(0, 6)).toEqual(["docker", "run", "--rm", "-i", "--cap-drop", "ALL"])
    expect(docker.includes("no-new-privileges=true")).toBe(true)
    expect(docker.at(-2)).toBe("echo")
    expect(dockerMountRefused("/etc")).toBe(true)
    expect(dockerMountRefused("/ws/project")).toBe(false)
    const ssh = sshRunArgv({ target: "box", argv: ["ls", "-la"], controlPath: "/tmp/cm.sock" })
    expect(ssh[0]).toBe("ssh")
    expect(ssh).toContain("box")
    expect(ssh.at(-1)).toBe("-la")
  })

  test("local foreground run: argv array to runner, env scrubbed of sentinel values", async () => {
    const stub = stubRunner()
    const service = createHermesTerminalBackendsService({
      runner: stub.runner,
      baseEnv: { OPENAI_API_KEY: SENTINEL, PATH: "/usr/bin", HERMES_HOME: "/home/profile", CUSTOM_FLAG: "1" },
      servedProfileHome: "/home/profile",
    })
    const result = await service.terminal({ argv: ["echo", "hi"], backend: "local" })
    expect(result.ok).toBe(true)
    expect(stub.spawns[0]?.argv).toEqual(["echo", "hi"])
    expect(stub.spawns[0]?.backend).toBe("local")
    const envJson = JSON.stringify(stub.spawns[0]?.env ?? {})
    expect(envJson.includes(SENTINEL)).toBe(false)
    expect(stub.spawns[0]?.env["OPENAI_API_KEY"]).toBeUndefined()
    expect(stub.spawns[0]?.env["PATH"]).toBe("/usr/bin")
    expectNoSentinel(result)
  })

  test("docker and ssh backends route through the same runner dep", async () => {
    const stub = stubRunner()
    const service = createHermesTerminalBackendsService({ runner: stub.runner, baseEnv: { PATH: "/bin" }, sshTarget: "sandbox" })
    const dockerResult = await service.terminal({ argv: ["pwd"], backend: "docker" })
    expect(dockerResult.ok).toBe(true)
    expect(stub.spawns[0]?.argv[0]).toBe("docker")
    const sshResult = await service.terminal({ argv: ["pwd"], backend: "ssh" })
    expect(sshResult.ok).toBe(true)
    expect(stub.spawns[1]?.argv[0]).toBe("ssh")
  })

  test("background conversion + process registry verbs + close_terminal hides without killing", async () => {
    const stub = stubRunner()
    const service = createHermesTerminalBackendsService({ runner: stub.runner, baseEnv: { PATH: "/bin" } })
    const bg = await service.terminal({ argv: ["sleep", "1"], backend: "local", timeout: 200 })
    expect(bg.ok).toBe(true)
    if (!bg.ok) throw new Error("expected background ok")
    expect(bg["background"]).toBe(true)
    const sessionId = bg["session_id"] as string
    const poll = await service.process_manage({ action: "poll", session_id: sessionId })
    expect(poll.ok).toBe(true)
    const wrote = await service.process_manage({ action: "write", session_id: sessionId, data: "x" })
    expect(wrote.ok).toBe(true)
    expect(stub.writes).toEqual(["x"])
    const read = service.read_terminal({ session_id: sessionId })
    expect(read.ok).toBe(true)
    if (read.ok) expect(read["text"]).toContain("hello")
    const hidden = service.close_terminal({ process_id: sessionId })
    expect(hidden.ok).toBe(true)
    if (hidden.ok) expect(hidden["hidden"]).toBe(true)
    expect(stub.kills.length).toBe(0)
    const killed = await service.process_manage({ action: "kill", session_id: sessionId })
    expect(killed.ok).toBe(true)
    expect(stub.kills.length).toBe(1)
    const listed = await service.process_manage({ action: "list" })
    expect(listed.ok).toBe(true)
  })

  test("workdir confinement refuses escapes; device backend is bound-only", async () => {
    expect(confineWorkdir("/ws/sub", "/ws")).toEqual({ ok: true, cwd: "/ws/sub" })
    expect(confineWorkdir("../etc", "/ws").ok).toBe(false)
    expect(confineWorkdir("/etc", "/ws").ok).toBe(false)
    const stub = stubRunner()
    const service = createHermesTerminalBackendsService({ runner: stub.runner, baseEnv: { PATH: "/bin" }, workspaceRoot: "/ws" })
    const refused = await service.terminal({ argv: ["pwd"], backend: "local", workdir: "/etc" })
    expect(refused.ok).toBe(false)
    expect(stub.spawns.length).toBe(0)
    const deviceNamed = await service.terminal({ argv: ["pwd"], backend: "device" })
    expect(deviceNamed.ok).toBe(false)
    if (!deviceNamed.ok) expect(deviceNamed.code).toBe("terminal_backend_device_bound_only")
    const deviceMissing = await service.deviceTerminal({ argv: ["pwd"] })
    expect(deviceMissing.ok).toBe(false)
    if (!deviceMissing.ok) expect(deviceMissing.code).toBe("hermes_terminal_device_exec_missing")
  })

  test("device exec carries the grant separately from the scrubbed env; modal cloud rides the fetcher", async () => {
    const seen: Array<Record<string, unknown>> = []
    const device = createHermesTerminalBackendsService({
      baseEnv: { OPENAI_API_KEY: SENTINEL, PATH: "/bin" },
      resolveSecret: resolveAll,
      deviceExec: {
        exec: async (input) => {
          seen.push({ argv: input.argv, env: input.env, grant: input.grant })
          return { stdout: "dev-out", stderr: "", exitCode: 0 }
        },
      },
    })
    const result = await device.deviceTerminal({ argv: ["whoami"] })
    expect(result.ok).toBe(true)
    expect(seen[0]?.["grant"]).toBe(SENTINEL)
    expect(JSON.stringify(seen[0]?.["env"] ?? {}).includes(SENTINEL)).toBe(false)
    expectNoSentinel(result)

    const cloud = countingFetcher((call) => (call.url.endsWith("/sandboxes") ? jsonResponse({ id: "sb-1" }) : jsonResponse({ stdout: "cloud-out", stderr: "", exit_code: 0 })))
    const modal = createHermesTerminalBackendsService({ fetcher: cloud.fetcher, resolveSecret: resolveAll, baseEnv: { PATH: "/bin" } })
    const modalResult = await modal.terminal({ argv: ["echo", "x"], backend: "modal" })
    expect(modalResult.ok).toBe(true)
    expect(cloud.calls[0]?.headers["Authorization"]).toBe(`Bearer ${SENTINEL}`)
    expectNoSentinel(modalResult)
    const noFetcher = createHermesTerminalBackendsService({ baseEnv: { PATH: "/bin" } })
    const refused = await noFetcher.terminal({ argv: ["echo"], backend: "daytona" })
    expect(refused.ok).toBe(false)
    if (!refused.ok) expect(refused.code).toBe("hermes_terminal_cloud_fetcher_missing")
  })

  test("plugin backend routing: singularity via registry, host-isolated refused, unknown unavailable", async () => {
    const stub = stubRunner()
    const service = createHermesTerminalBackendsService({
      runner: stub.runner,
      baseEnv: { PATH: "/bin" },
      pluginBackends: { singularity: { buildArgv: ({ argv }) => ["singularity", "exec", "img.sif", ...argv] } },
    })
    const result = await service.terminal({ argv: ["pwd"], backend: "singularity" })
    expect(result.ok).toBe(true)
    expect(stub.spawns[0]?.argv.slice(0, 3)).toEqual(["singularity", "exec", "img.sif"])
    const bare = createHermesTerminalBackendsService({ runner: stub.runner, baseEnv: { PATH: "/bin" } })
    const unknown = await bare.terminal({ argv: ["pwd"], backend: "singularity" })
    expect(unknown.ok).toBe(false)
    if (!unknown.ok) expect(unknown.code).toBe("terminal_backend_unavailable")
  })

  test("missing runner refuses by exact dep name", async () => {
    const service = createHermesTerminalBackendsService({ baseEnv: { PATH: "/bin" } })
    const result = await service.terminal({ argv: ["echo"], backend: "local" })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.code).toBe("hermes_terminal_runner_missing")
      expect(result["missingDep"]).toBe("hermes-terminal-runner")
    }
  })
})

// ---------------------------------------------------------------------------
// execute_code kernel boundary
// ---------------------------------------------------------------------------

function stubKernelRunner(replyStdout = "cell-output"): { runner: HermesCodeKernelRunner; spawns: Array<{ argv: string[]; env: Record<string, string>; cwd?: string }>; kills: number } {
  const spawns: Array<{ argv: string[]; env: Record<string, string>; cwd?: string }> = []
  let kills = 0
  let count = 0
  const runner: HermesCodeKernelRunner = {
    spawn: (argv, opts) => {
      spawns.push({ argv: [...argv], env: opts.env, cwd: opts.cwd })
      const handle: HermesKernelHandle = {
        pid: 777,
        send: async (req) => {
          count += 1
          return { id: req.id, status: "ok", stdout: replyStdout, stderr: "", traceback: "", execution_count: count, cwd: "/ws" }
        },
        kill: () => {
          kills += 1
        },
        wait: async () => ({ exitCode: 0 }),
      }
      return handle
    },
  }
  return { runner, spawns, get kills() { return kills } }
}

describe("hermes-execute-code", () => {
  test("child env: secret names scrubbed first, RPC/UTF-8/PYTHONPATH injected after", () => {
    const built = buildHermesExecuteCodeEnv({
      baseEnv: { OPENAI_API_KEY: SENTINEL, PATH: "/bin", HOME: "/home/u", MY_TOKEN: "tok", CUSTOM: "y", HERMES_PROFILE: "p" },
      rpcEndpoint: "hermes-rpc:local",
      rpcToken: "rpc-token-value",
      tmpdir: "/stage",
    })
    expect(JSON.stringify(built.env).includes(SENTINEL)).toBe(false)
    expect(built.env["OPENAI_API_KEY"]).toBeUndefined()
    expect(built.env["MY_TOKEN"]).toBeUndefined()
    expect(built.env["CUSTOM"]).toBeUndefined()
    expect(built.env["HERMES_RPC_TOKEN"]).toBe("rpc-token-value")
    expect(built.env["PYTHONIOENCODING"]).toBe("utf-8")
    expect(built.env["PYTHONPATH"]).toBe("/stage")
    expect(built.removedNames).toContain("OPENAI_API_KEY")
  })

  test("local kernel: argv spawn with scrubbed env, reset kills and respawns, result never carries secrets", async () => {
    const stub = stubKernelRunner()
    const service = createHermesExecuteCodeService({
      kernelRunner: stub.runner,
      baseEnv: { OPENAI_API_KEY: SENTINEL, PATH: "/bin" },
      rpcToken: "rpc-token-value",
      stagingDir: "/stage",
    })
    const first = await service.execute({ code: "print(1)", sessionID: "s1" })
    expect(first.ok).toBe(true)
    expect(first.stdout).toBe("cell-output")
    expect(first.kernel).toBe("local")
    expect(stub.spawns[0]?.argv[0]).toBe("python3")
    expect(JSON.stringify(stub.spawns[0]?.env ?? {}).includes(SENTINEL)).toBe(false)
    expectNoSentinel(first)
    expect(JSON.stringify(first).includes("rpc-token-value")).toBe(false)
    const reset = await service.execute({ code: "print(2)", sessionID: "s1", reset: true })
    expect(reset.ok).toBe(true)
    expect(stub.kills).toBe(1)
    expect(stub.spawns.length).toBe(2)
  })

  test("remote request-file mode exchanges cell_req/cell_res over the injected fetcher", async () => {
    const { fetcher, calls } = countingFetcher((call) => {
      if (call.method === "POST") return { status: 200, json: {} }
      return jsonResponse({ id: "cell-1", status: "ok", stdout: "remote-out", stderr: "", traceback: "", execution_count: 1, cwd: "/remote" })
    })
    const service = createHermesExecuteCodeService({ remoteBaseUrl: "http://127.0.0.1:4711", fetcher, baseEnv: { PATH: "/bin" } })
    const result = await service.execute({ code: "print(3)", sessionID: "r1" })
    expect(result.ok).toBe(true)
    expect(result.kernel).toBe("remote")
    expect(result.stdout).toBe("remote-out")
    expect(calls[0]?.url).toBe("http://127.0.0.1:4711/cells/cell_req_000001.json")
    expect(calls[1]?.url).toContain("cell_res_000001.json")
  })

  test("missing kernel deps refuse by exact dep name; command/code guards mirror the W5 shell", async () => {
    const service = createHermesExecuteCodeService({ baseEnv: { PATH: "/bin" } })
    const missing = await service.execute({ code: "print(1)" })
    expect(missing.ok).toBe(false)
    expect(missing.code).toBe("hermes_code_kernel_runner_missing")
    const wrongTool = await service.execute({ command: "ls" })
    expect(wrongTool.code).toBe("execute_code_wrong_tool_terminal")
    const noCode = await service.execute({})
    expect(noCode.code).toBe("execute_code_code_required")
  })

  test("RPC pipeline: token check, allowlist, budget; refusals are free", async () => {
    const counter = { count: 0 }
    const dispatch = async (tool: string) => `did-${tool}`
    const badToken = await handleHermesSandboxRpc({ request: { token: "wrong", tool: "terminal", args: {} }, expectedToken: "tok", allowedTools: new Set(["terminal"]), counter, maxToolCalls: 1, dispatch })
    expect(badToken.ok).toBe(false)
    expect(counter.count).toBe(0)
    const disallowed = await handleHermesSandboxRpc({ request: { token: "tok", tool: "nope", args: {} }, expectedToken: "tok", allowedTools: new Set(["terminal"]), counter, maxToolCalls: 1, dispatch })
    expect(disallowed.ok).toBe(false)
    expect(counter.count).toBe(0)
    const okCall = await handleHermesSandboxRpc({ request: { token: "tok", tool: "terminal", args: { argv: ["echo"] } }, expectedToken: "tok", allowedTools: new Set(["terminal"]), counter, maxToolCalls: 1, dispatch })
    expect(okCall.ok).toBe(true)
    expect(counter.count).toBe(1)
    const over = await handleHermesSandboxRpc({ request: { token: "tok", tool: "terminal", args: {} }, expectedToken: "tok", allowedTools: new Set(["terminal"]), counter, maxToolCalls: 1, dispatch })
    if (!over.ok) expect(over.code).toBe("rpc_budget_exceeded")
  })

  test("inert-cell classifier and head/tail cap", () => {
    expect(classifyHermesCellForLifecycleGuard("import json\nprint(json.dumps({'a': 1}))").inert).toBe(true)
    expect(classifyHermesCellForLifecycleGuard("import subprocess\nsubprocess.run(['ls'])").inert).toBe(false)
    expect(classifyHermesCellForLifecycleGuard("def f():\n    return 1").inert).toBe(false)
    expect(classifyHermesCellForLifecycleGuard("print(os.getcwd())").inert).toBe(false)
    const clipped = hermesHeadTail("x".repeat(60_000))
    expect(clipped.clipped).toBe(true)
    expect(clipped.text.length).toBeLessThan(51_000)
  })
})

// ---------------------------------------------------------------------------
// Computer use translation over the fake engine
// ---------------------------------------------------------------------------

function fakeEngine(): { engine: ComputerEnginePort; runs: ComputerAction[] } {
  const runs: ComputerAction[] = []
  const engine: ComputerEnginePort = {
    probe: async () => ({ available: true, path: "/fake/engine", version: "1.0.0" }),
    run: async (action) => {
      runs.push(action)
      const act = typeof action === "string" ? action : String((action as Record<string, unknown>)["action"] ?? "")
      if (act === "capture") {
        return {
          ok: true,
          output: {
            screenshot: "data:image/png;base64,AAAA",
            window: { app: "App", width: 1000, height: 800 },
            elements: [
              { label: "OK", role: "button", element_token: "tok-ok-1", app: "App" },
              { label: "OK", role: "button", element_token: "tok-ok-2", app: "App" },
              { label: "Cancel", role: "button", app: "App" },
            ],
          },
        }
      }
      if (act === "list_windows") return { ok: true, output: { windows: [{ title: "Main", app: "App" }] } }
      return { ok: true, output: { did: act } }
    },
    stop: async () => undefined,
    resume: async () => undefined,
  }
  return { engine, runs }
}

describe("hermes-computer-use", () => {
  test("capture som normalizes numbered token-bearing elements into the multimodal envelope", async () => {
    const { engine } = fakeEngine()
    const service = createHermesComputerUseService({ engine })
    const result = await service.computerUse({ action: "capture", mode: "som" })
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result["_multimodal"]).toBe(true)
      const elements = result["elements"] as HermesUiElement[]
      expect(elements[0]?.index).toBe(1)
      expect(elements[0]?.element_token).toBe("tok-ok-1")
      expect(elements[2]?.element_token).toBeUndefined()
    }
  })

  test("grounding: token required, ambiguous label refused, coordinate normalization", async () => {
    const elements: HermesUiElement[] = [
      { index: 1, label: "OK", role: "button", element_token: "t1" },
      { index: 2, label: "OK", role: "button", element_token: "t2" },
      { index: 3, label: "Cancel", role: "button" },
    ]
    expect(resolveHermesPress(elements, { element: 1 }).ok).toBe(true)
    const ambiguous = resolveHermesPress(elements, { label: "OK" })
    expect(ambiguous.ok).toBe(false)
    if (!ambiguous.ok) expect(ambiguous.code).toBe("computer_element_ambiguous")
    const noToken = resolveHermesPress(elements, { element: 3 })
    expect(noToken.ok).toBe(false)
    if (!noToken.ok) expect(noToken.code).toBe("computer_element_token_missing")
    const coord = normalizeHermesCoordinate([500, 400], { width: 1000, height: 800 })
    expect(coord.ok).toBe(true)
    if (coord.ok) {
      expect(coord.coordinate.x).toBe(0.5)
      expect(coord.coordinate.y).toBe(0.5)
    }
    expect(normalizeHermesCoordinate([2000, 10], { width: 1000, height: 800 }).ok).toBe(false)
    expect(normalizeHermesCoordinate(["x", 1], undefined).ok).toBe(false)
  })

  test("safety gates: unconfirmed input refused before the engine, confirmed click reaches it", async () => {
    const { engine, runs } = fakeEngine()
    const service = createHermesComputerUseService({ engine })
    await service.computerUse({ action: "capture", mode: "som" })
    const before = runs.length
    const unconfirmed = await service.computerUse({ action: "click", element: 1 })
    expect(unconfirmed.ok).toBe(false)
    if (!unconfirmed.ok) expect(unconfirmed.code).toBe("computer_approval_required")
    expect(runs.length).toBe(before)
    const clicked = await service.computerUse({ action: "click", element: 1, __userConfirmed: true })
    expect(clicked.ok).toBe(true)
    expect(runs.length).toBe(before + 1)
    const shape = validateHermesComputerStep({ action: "click" })
    expect(shape.ok).toBe(false)
  })

  test("run_steps validates each step and verifies expected windows independently", async () => {
    const { engine } = fakeEngine()
    const service = createHermesComputerUseService({ engine })
    await service.computerUse({ action: "capture", mode: "som" })
    const result = await service.computerUse({
      action: "run_steps",
      __userConfirmed: true,
      steps: [{ action: "wait", seconds: 1 }, { action: "click", element: 1 }],
      expected_windows: ["Main"],
    })
    expect(result.ok).toBe(true)
    if (result.ok) expect(result["verified"]).toBe(true)
  })

  test("doctor verdicts and single-active-provider discovery", async () => {
    expect(hermesComputerDoctorVerdict({ available: true })).toEqual({ schema_version: "1", exit: 0, status: "ok" })
    expect(hermesComputerDoctorVerdict({ available: false }).exit).toBe(2)
    expect(selectHermesComputerProvider("cua", ["cua"])).toEqual({ ok: true, provider: "cua", driver: "port-engine-substituted" })
    expect(selectHermesComputerProvider("ghost", ["cua"]).ok).toBe(false)
    const missing = createHermesComputerUseService({})
    const doctor = await missing.doctor()
    expect(doctor["exit"]).toBe(2)
    const refused = await missing.computerUse({ action: "capture" })
    expect(refused.ok).toBe(false)
    if (!refused.ok) expect(refused.code).toBe("hermes_computer_use_service_missing")
  })
})

// ---------------------------------------------------------------------------
// Speech (TTS/STT/live/wake)
// ---------------------------------------------------------------------------

describe("hermes-speech", () => {
  test("TTS openai cloud: authorization header only, normalized result", async () => {
    const { fetcher, calls } = countingFetcher(() => ({ status: 200, text: "audio-bytes" }))
    const service = createHermesSpeechService({ fetcher, resolveSecret: resolveAll })
    const result = await service.speak({ text: "Hello **world**", provider: "openai" })
    expect(result.success).toBe(true)
    expect(calls[0]?.url).toBe("https://api.openai.com/v1/audio/speech")
    expect(calls[0]?.headers["Authorization"]).toBe(`Bearer ${SENTINEL}`)
    expect((calls[0]?.body as Record<string, unknown>)["input"]).toBe("Hello world")
    expectNoSentinel(result)
  })

  test("TTS edge local: argv runner dep, missing runner refuses by binary name", async () => {
    const runs: string[][] = []
    const withRunner = createHermesSpeechService({
      commandRunner: {
        run: async (argv) => {
          runs.push([...argv])
          return { exitCode: 0, stdout: "", stderr: "" }
        },
      },
      baseEnv: { PATH: "/bin" },
    })
    const ok = await withRunner.speak({ text: "hi", provider: "edge" })
    expect(ok.success).toBe(true)
    expect(runs[0]?.[0]).toBe("edge-tts")
    const bare = createHermesSpeechService({})
    const refused = await bare.speak({ text: "hi", provider: "edge" })
    expect(refused.success).toBe(false)
    expect(refused.code).toBe("hermes_speech_command_runner_missing")
    expect(refused["missingBinary"]).toBe("edge-tts")
  })

  test("chunking never truncates, spoken-text normalize, container sniff/repair", () => {
    const long = "word ".repeat(300)
    const chunks = chunkHermesTtsText(long, 100)
    expect(chunks.length).toBeGreaterThan(1)
    for (const chunk of chunks) expect(chunk.length).toBeLessThanOrEqual(100)
    expect(chunks.join(" ").split(/\s+/).length).toBe(300)
    expect(normalizeHermesSpokenText("# Title\n\n- **bold** [link](https://x.example)")).toBe("Title bold link")
    expect(sniffHermesAudioContainer(new Uint8Array([0x49, 0x44, 0x33, 0x03]))).toBe("mp3")
    expect(sniffHermesAudioContainer(new Uint8Array([0x52, 0x49, 0x46, 0x46]))).toBe("wav")
    expect(repairHermesAudioExt(".ogg", "mp3")).toBe(".mp3")
  })

  test("STT cloud openai + local runner + empty-stdout refusal + command placeholders", async () => {
    const { fetcher, calls } = countingFetcher(() => jsonResponse({ text: "hello transcript" }))
    const service = createHermesSpeechService({ fetcher, resolveSecret: resolveAll })
    const cloud = await service.transcribe({ provider: "openai", file: "/tmp/a.ogg", language: "en" })
    expect(cloud.success).toBe(true)
    expect(cloud.transcript).toBe("hello transcript")
    expect(calls[0]?.url).toContain("/audio/transcriptions")
    expectNoSentinel(cloud)

    const local = createHermesSpeechService({
      commandRunner: { run: async () => ({ exitCode: 0, stdout: "local words\n", stderr: "" }) },
      baseEnv: { PATH: "/bin" },
    })
    const localResult = await local.transcribe({ provider: "local_command", file: "/tmp/a.wav" })
    expect(localResult.transcript).toBe("local words")
    const empty = createHermesSpeechService({
      commandRunner: { run: async () => ({ exitCode: 0, stdout: "", stderr: "" }) },
      baseEnv: { PATH: "/bin" },
    })
    const emptyResult = await empty.transcribe({ provider: "local", file: "/tmp/a.wav" })
    expect(emptyResult.success).toBe(false)

    expect(substituteHermesCommandPlaceholders(["whisper", "{file}", "--lang={language}"], { file: "a.wav", language: "en" })).toEqual(["whisper", "a.wav", "--lang=en"])
    expect(planHermesSttChunks({ provider: "openai", bytes: 30_000_000, seconds: 10 }).chunks.length).toBe(2)
    expect(elevenlabsErrorDetail({ detail: { message: "quota exceeded" } })).toBe("quota exceeded")
  })

  test("live engine auto-resolution + chained fallback + wake engines", async () => {
    expect(resolveHermesLiveEngine("auto", new Set(["grok-live"])).mode).toBe("grok-live")
    expect(resolveHermesLiveEngine("auto", new Set()).mode).toBe("chained")
    expect(resolveHermesLiveEngine("gpt-live", new Set()).chained).toBe(true)
    const service = createHermesSpeechService({})
    const chained = await service.liveSession({ engine: "auto", credentialed: [] })
    expect(chained.success).toBe(true)
    expect(chained.engine).toBe("chained")
    const wakeMissing = await service.detectWake({ engine: "porcupine" })
    expect(wakeMissing.success).toBe(false)
    expect(wakeMissing.code).toBe("hermes_wake_engine_missing")
    const withWake = createHermesSpeechService({ wakeEngines: { porcupine: { detects: async () => true } } })
    const detected = await withWake.detectWake({ engine: "porcupine", bytesBase64: "AA==" })
    expect(detected.detected).toBe(true)
    expect(isHermesHallucinatedTranscript("[inaudible]")).toBe(true)
    expect(hermesWakeGateAllows("hey hermes do x", ["hey hermes"])).toBe(true)
    expect(hermesWakeGateAllows("do x", ["hey hermes"])).toBe(false)
  })

  test("W8 voice-pipeline deps: stt/tts engines bridge, live refusal is coded", async () => {
    const deps = createHermesSpeechVoiceDeps({
      commandRunner: {
        run: async (argv) => (argv[0] === "whisper" ? { exitCode: 0, stdout: "voice words", stderr: "" } : { exitCode: 0, stdout: "", stderr: "" }),
      },
      baseEnv: { PATH: "/bin" },
    })
    expect(deps.stt?.name).toBe("hermes-voice-stt")
    const transcript = await deps.stt!.transcribe({ mimeType: "audio/ogg", path: "/tmp/v.ogg" })
    expect(transcript.text).toBe("voice words")
    const liveCall = await deps.live!.startCall({ sessionKey: "s1", format: { sampleRateHz: 24000, channels: 1, sampleFormat: "int16" } })
    expect(liveCall.callId).toBe("s1")
  })

  test("streaming TTS yields sentences in order", async () => {
    const service = createHermesSpeechService({
      commandRunner: { run: async () => ({ exitCode: 0, stdout: "", stderr: "" }) },
      baseEnv: { PATH: "/bin" },
    })
    const sentences: string[] = []
    for await (const frame of service.streamPcm({ text: "One. Two! Three?", provider: "edge" })) sentences.push(frame.sentence)
    expect(sentences).toEqual(["One.", "Two!", "Three?"])
  })
})

// ---------------------------------------------------------------------------
// MCP client + admission gate
// ---------------------------------------------------------------------------

describe("hermes-mcp-client", () => {
  test("admission gate defaults to deny and admits only allowlisted candidates (registers nothing)", () => {
    const denied = admitHermesMcpTools({ server: "srv", tools: [{ name: "echo" }] })
    expect(denied.code).toBe("mcp_admission_denied_default")
    expect(denied.admitted.length).toBe(0)
    const admitted = admitHermesMcpTools({ server: "srv", tools: [{ name: "echo", description: "Echo" }, { name: "hide" }], allowlist: { enabled: true, servers: ["srv"], tools: ["srv/echo"] } })
    expect(admitted.code).toBe("admitted")
    expect(admitted.admitted[0]?.name).toBe("mcp_srv_echo")
    expect(admitted.admitted[0]?.toolset).toBe("mcp-srv")
    expect(admitted.refused.length).toBe(1)
  })

  test("http handshake: initialize with protocol version, tools/list, admission-scoped candidates", async () => {
    const { fetcher, calls } = countingFetcher((call) => {
      const body = call.body as Record<string, unknown>
      if (body["method"] === "initialize") return { status: 200, json: { jsonrpc: "2.0", id: body["id"], result: { protocolVersion: "2024-11-05" } }, headers: { "mcp-session-id": "sess-1" } }
      if (body["method"] === "tools/list") return jsonResponse({ jsonrpc: "2.0", id: body["id"], result: { tools: [{ name: "echo", description: "Echo", inputSchema: { type: "object" } }] } })
      return jsonResponse({ jsonrpc: "2.0", id: body["id"], result: { content: [{ type: "text", text: "hi" }] } })
    })
    const service = createHermesMcpClientService({ fetcher, resolveSecret: resolveAll })
    service.registerServer({ name: "srv", config: { url: "https://mcp.example.test/mcp" } })
    const denied = await service.discover({ name: "srv" })
    expect(denied.success).toBe(true)
    expect(denied.admission?.code).toBe("mcp_admission_denied_default")
    const allowed = await service.discover({ name: "srv", allowlist: { enabled: true, servers: ["srv"] } })
    expect(allowed.admission?.code).toBe("admitted")
    expect(allowed.admission?.admitted[0]?.name).toBe("mcp_srv_echo")
    const initBody = calls.find((c) => (c.body as Record<string, unknown>)["method"] === "initialize")?.body as Record<string, unknown>
    const initParams = initBody["params"] as Record<string, unknown>
    expect(initParams["protocolVersion"]).toBe("2024-11-05")
    expect((initParams["clientInfo"] as Record<string, unknown>)["name"]).toBe("omo-opencode-port")
    const called = await service.callTool({ server: "srv", tool: "echo", args: { text: "x" } })
    expect(called.success).toBe(true)
  })

  test("stdio transport over argv runner with scrubbed env and ref-resolved values", async () => {
    const lines: string[] = []
    const spawns: Array<{ argv: string[]; env: Record<string, string> }> = []
    let idx = 0
    const responses = [
      JSON.stringify({ jsonrpc: "2.0", id: 1, result: { protocolVersion: "2024-11-05" } }),
      JSON.stringify({ jsonrpc: "2.0", id: 2, result: { tools: [{ name: "ping", description: "Ping" }] } }),
    ]
    const runner: HermesMcpStdioRunner = {
      spawn: async (argv, opts) => {
        spawns.push({ argv: [...argv], env: opts.env })
        const handle: HermesMcpStdioHandle = {
          pid: 99,
          send: (line: string) => {
            lines.push(line)
          },
          nextLine: async () => responses[idx++] ?? "{}",
          close: () => undefined,
        }
        return handle
      },
    }
    const service = createHermesMcpClientService({
      stdioRunner: runner,
      baseEnv: { OPENAI_API_KEY: SENTINEL, PATH: "/bin" },
      resolveSecret: async (ref) => (ref === "env:FOO" ? "foo-value" : { ok: false as const }),
    })
    service.registerServer({ name: "local-srv", config: { command: "fake-mcp", args: ["--stdio"], env: { FOO: "env:FOO" } } })
    const discovered = await service.discover({ name: "local-srv", allowlist: { enabled: true, servers: ["local-srv"] } })
    expect(discovered.success).toBe(true)
    expect(spawns[0]?.argv).toEqual(["fake-mcp", "--stdio"])
    expect(spawns[0]?.env["FOO"]).toBe("foo-value")
    expect(JSON.stringify(spawns[0]?.env ?? {}).includes(SENTINEL)).toBe(false)
    expect(lines[0]).toContain('"initialize"')
    // Lazy-from-cache: no second spawn.
    const lazy = await service.discover({ name: "local-srv", lazy: true, allowlist: { enabled: true, servers: ["local-srv"] } })
    expect(lazy.success).toBe(true)
    expect(spawns.length).toBe(1)
  })

  test("circuit cooldown, oauth-required taxonomy, literal secret config refusal", async () => {
    expect(classifyHermesMcpError(new Error("401 Unauthorized")).code).toBe("mcp_oauth_required")
    expect(classifyHermesMcpError(new Error("connect ECONNREFUSED")).code).toBe("mcp_connect_failed")
    const literal = parseHermesMcpServerConfig("bad", { url: "https://mcp.example.test", headers: { Authorization: "Bearer real-secret-value-here" } })
    expect(literal.ok).toBe(false)
    if (!literal.ok) expect(literal.code).toBe("mcp_server_literal_secret_refused")

    let now = 1000
    const failing = countingFetcher(() => {
      throw new Error("connect ECONNREFUSED")
    })
    const service = createHermesMcpClientService({ fetcher: failing.fetcher, nowMs: () => now })
    service.registerServer({ name: "down", config: { url: "https://down.example.test/mcp" } })
    const first = await service.discover({ name: "down" })
    expect(first.success).toBe(false)
    const cooled = await service.discover({ name: "down" })
    expect(cooled.success).toBe(false)
    if (!cooled.success) expect(cooled.code).toBe("mcp_circuit_open")
    now = 999_999
    const retry = await service.discover({ name: "down" })
    expect(retry.success).toBe(false)
    expect(failing.calls.length).toBeGreaterThan(1)

    const unauthorized = countingFetcher(() => ({ status: 401, json: {} }))
    const oauthService = createHermesMcpClientService({ fetcher: unauthorized.fetcher })
    oauthService.registerServer({ name: "locked", config: { url: "https://locked.example.test/mcp" } })
    const locked = await oauthService.discover({ name: "locked" })
    expect(locked.success).toBe(false)
    if (!locked.success) expect(locked.code).toBe("mcp_oauth_required")
  })

  test("manage_connections: hosted removal stays portal-only, plain servers manageable; catalog missing dep", async () => {
    const service = createHermesMcpClientService({})
    service.registerServer({ name: "plain", config: { url: "https://plain.example.test/mcp" } })
    service.registerServer({ name: "hosted1", config: { url: "https://hosted.example.test/mcp", hosted: true } })
    const status = await service.manageConnections({ action: "status" })
    expect(status.success).toBe(true)
    const refusedRemove = await service.manageConnections({ action: "remove", server: "hosted1" })
    expect(refusedRemove.success).toBe(false)
    if (!refusedRemove.success) expect(refusedRemove.code).toBe("mcp_hosted_portal_only")
    const removed = await service.manageConnections({ action: "remove", server: "plain" })
    expect(removed.success).toBe(true)
    const catalog = await service.manageCatalog({ action: "search", query: "x" })
    expect(catalog.success).toBe(false)
    if (!catalog.success) expect(catalog.code).toBe("hermes_catalog_provider_missing")
  })

  test("feature registers services only and claims zero tools", () => {
    const feature = createHermesMcpClientFeature({})
    expect(feature.claims?.tools).toBeUndefined()
    const services = new Map<string, unknown>()
    const ctx = { services, log: () => undefined, config: {} } as unknown as FeatureContext
    feature.init(ctx)
    expect(services.has("hermes-mcp-client")).toBe(true)
    const imageFeature = createHermesImageGenFeature({})
    expect(imageFeature.claims?.tools).toBeUndefined()
  })
})

// ---------------------------------------------------------------------------
// W5 shells end-to-end with W9 services injected
// ---------------------------------------------------------------------------

describe("w5 shells backed by w9 services", () => {
  test("web_search tool handler returns the normalized W9 result", async () => {
    const { fetcher } = countingFetcher(() => jsonResponse({ web: { results: [{ title: "Shell", url: "https://shell.example/1", description: "d" }] } }))
    const webService = createHermesWebSearchService({ fetcher, resolveSecret: resolveAll })
    const handlers = createHermesWebMediaHandlers({ webSearch: webService })
    const result = await handlers["web_search"]!({ query: "q", provider: "brave-free" }, { sessionID: "s1", services: new Map() }) as { success?: boolean }
    expect(result.success).toBe(true)
    const data = (result as { data?: { web?: Array<Record<string, unknown>> } }).data
    expect(data?.web?.[0]?.["title"]).toBe("Shell")
    expectNoSentinel(result)
  })

  test("image_generate + text_to_speech shells reach W9 services; missing dep still refuses by name", async () => {
    const img = countingFetcher(() => jsonResponse({ data: [{ url: "https://cdn.example/shell.png" }] }))
    const imageService = createHermesImageGenService({ fetcher: img.fetcher, resolveSecret: resolveAll })
    const speechService = createHermesSpeechService({
      commandRunner: { run: async () => ({ exitCode: 0, stdout: "", stderr: "" }) },
      baseEnv: { PATH: "/bin" },
    })
    const handlers = createHermesWebMediaHandlers({ imageGenerate: imageService, textToSpeech: speechService })
    const imageResult = await handlers["image_generate"]!({ prompt: "shell", provider: "xai" }, { sessionID: "s1", services: new Map() })
    expect((imageResult as { success?: boolean }).success).toBe(true)
    const ttsResult = await handlers["text_to_speech"]!({ text: "say this", provider: "edge" }, { sessionID: "s1", services: new Map() })
    expect((ttsResult as { success?: boolean }).success).toBe(true)
    const bare = createHermesWebMediaHandlers({})
    const refused = await bare["image_generate"]!({ prompt: "x" }, { sessionID: "s1", services: new Map() })
    expect((refused as { code?: string }).code).toBe("hermes_image_generate_service_missing")
  })

  test("computer_use + terminal + execute_code shells dispatch to W9 services", async () => {
    const { engine } = fakeEngine()
    const computerService = createHermesComputerUseService({ engine })
    const desktop = createHermesDesktopHandlers({ computerService: computerService as unknown as Record<string, unknown> })
    const captured = await desktop["computer_use"]!({ action: "capture", mode: "som" }, { sessionID: "s1", services: new Map() })
    expect((captured as { ok?: boolean }).ok).toBe(true)

    const stub = stubRunner()
    const terminalService = createHermesTerminalBackendsService({ runner: stub.runner, baseEnv: { PATH: "/bin" } })
    const terminalHandlers = createHermesTerminalHandlers({ terminalService: terminalService as unknown as Record<string, unknown> })
    const ran = await terminalHandlers["terminal"]!({ argv: ["echo", "shell"] }, { sessionID: "s1", services: new Map() })
    expect((ran as { ok?: boolean }).ok).toBe(true)
    const shellString = await terminalHandlers["terminal"]!({ command: "echo shell" }, { sessionID: "s1", services: new Map() })
    expect((shellString as { code?: string }).code).toBe("hermes_terminal_argv_required")

    const kernel = stubKernelRunner()
    const codeService = createHermesExecuteCodeService({ kernelRunner: kernel.runner, baseEnv: { PATH: "/bin" } })
    const delegation = createHermesDelegationHandlers({ codeKernel: codeService as unknown as Record<string, unknown> })
    const executed = await delegation["execute_code"]!({ code: "print(1)" }, { sessionID: "s1", services: new Map() })
    expect((executed as { ok?: boolean }).ok).toBe(true)
  })
})
