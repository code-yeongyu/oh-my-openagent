// given / when / then
import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { HostClient, V1ToolDefinition } from "../src/kernel/host-types.ts"
import { createFeatureContext } from "../src/kernel/context.ts"
import type { MicroFeature } from "../src/kernel/micro-feature.ts"
import {
  clampHermesVisionRegion,
  createHermesVisionAnalyzeFeature,
  createHermesVisionAnalyzeService,
  hermesVisionProvider,
  HERMES_VISION_AUTO_ORDER,
  HERMES_VISION_PROVIDERS,
  normalizeHermesVisionRegion,
  sniffHermesImageMime,
  type HermesVisionHttpFetcher,
  type HermesVisionHttpResponse,
} from "../src/features/hermes-vision-analyze.ts"
import {
  createHermesVideoAnalyzeFeature,
  createHermesVideoAnalyzeService,
  hermesVideoMimeForSource,
  hermesVideoSampleTimestamps,
  isHermesVideoUnsupportedError,
  mergeHermesVideoFrameAnalyses,
  type HermesVideoHttpFetcher,
  type HermesVideoHttpResponse,
  type HermesVideoSampleInput,
} from "../src/features/hermes-video-analyze.ts"
import type { HermesSecretResolver } from "../src/features/hermes-image-gen.ts"
import { createHermesToolsWebMediaFeature } from "../src/features/hermes-tools-web-media.ts"

const SENTINEL = "SENTINEL_VISION_VIDEO_SECRET_9d3e77aa"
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

function expectCleanCall(call: RecordedCall): void {
  expect(call.url.includes(SENTINEL)).toBe(false)
  expect(JSON.stringify(call.body ?? {}).includes(SENTINEL)).toBe(false)
}

function countingFetcher(handler: (call: RecordedCall, n: number) => HermesVisionHttpResponse): { fetcher: HermesVisionHttpFetcher; calls: RecordedCall[] } {
  const calls: RecordedCall[] = []
  const fetcher: HermesVisionHttpFetcher = async (req) => {
    const call: RecordedCall = { url: req.url, method: req.method, headers: req.headers, body: req.body }
    calls.push(call)
    return handler(call, calls.length)
  }
  return { fetcher, calls }
}

const resolveAll: HermesSecretResolver = async () => SENTINEL
const resolveNone: HermesSecretResolver = async () => ({ ok: false as const })

function resolverFor(allowed: Record<string, string>): { resolveSecret: HermesSecretResolver; refs: string[] } {
  const refs: string[] = []
  const resolveSecret: HermesSecretResolver = async (ref) => {
    refs.push(ref)
    const value = allowed[ref]
    return value !== undefined ? value : { ok: false as const }
  }
  return { resolveSecret, refs }
}

function pngBytes(): Uint8Array {
  return new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4, 5, 6, 7, 8])
}
function jpegBytes(): Uint8Array {
  return new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70, 0, 1, 0xff, 0xd9])
}
function heicBytes(): Uint8Array {
  const head = new TextEncoder().encode("heic")
  const bytes = new Uint8Array(24)
  bytes[3] = 24
  bytes.set(new TextEncoder().encode("ftyp"), 4)
  bytes.set(head, 8)
  return bytes
}
function videoBytes(): Uint8Array {
  const bytes = new Uint8Array(32)
  bytes[3] = 24
  bytes.set(new TextEncoder().encode("ftyp"), 4)
  bytes.set(new TextEncoder().encode("mp42"), 8)
  for (let i = 16; i < bytes.length; i += 1) bytes[i] = i
  return bytes
}
function b64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64")
}
function dataUrl(bytes: Uint8Array, mime: string): string {
  return `data:${mime};base64,${b64(bytes)}`
}
function chatJson(text: string): unknown {
  return { choices: [{ message: { content: text } }] }
}
function anthropicJson(text: string): unknown {
  return { content: [{ type: "text", text }] }
}
function geminiJson(text: string): unknown {
  return { candidates: [{ content: { parts: [{ text }] } }] }
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}
function codeOf(result: unknown): string {
  return isRecord(result) && typeof result["code"] === "string" ? (result["code"] as string) : ""
}
function chatContentParts(body: unknown): Record<string, unknown>[] {
  if (!isRecord(body)) return []
  const messages = body["messages"]
  const first = Array.isArray(messages) && isRecord(messages[0]) ? messages[0] : undefined
  const content = first?.["content"]
  return Array.isArray(content) ? content.filter(isRecord) : []
}
function decodeB64(value: unknown): Uint8Array {
  expect(typeof value).toBe("string")
  return new Uint8Array(Buffer.from(value as string, "base64"))
}

const mockClient: HostClient = {
  session: {
    prompt: async () => undefined,
    promptAsync: async () => undefined,
    messages: async () => undefined,
    abort: async () => undefined,
  },
}

async function initFeature<C>(
  feature: MicroFeature<C>,
  directory: string,
  services: Map<string, unknown> = new Map(),
): Promise<{ services: Map<string, unknown>; tools: Record<string, V1ToolDefinition> }> {
  const composed = createFeatureContext({ client: mockClient, directory, durableConfig: {}, services })
  const reg = await feature.init(composed.forFeature(feature))
  return { services, tools: (reg.tools ?? {}) as Record<string, V1ToolDefinition> }
}

function freshDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix))
}

// ---------------------------------------------------------------------------
// Vision: catalog + mime sniff + region pure fns
// ---------------------------------------------------------------------------

describe("hermes-vision-analyze catalog", () => {
  test("#given the evidenced provider rows #when listed #then exact canonical names, wires, defaults, and native-video flags hold", () => {
    expect(HERMES_VISION_PROVIDERS.map((r) => r.name)).toEqual([
      "openrouter", "nous", "deepinfra", "openai-api", "anthropic", "openai-codex", "xai", "zai", "xiaomi", "gemini", "custom",
    ])
    expect(HERMES_VISION_AUTO_ORDER).toEqual(["openrouter", "nous", "deepinfra"])
    expect(hermesVisionProvider("or")?.name).toBe("openrouter")
    expect(hermesVisionProvider("openai")?.name).toBe("openai-api")
    expect(hermesVisionProvider("openai-api")?.wire).toBe("responses")
    expect(hermesVisionProvider("openai-api")?.nativeVideo).toBe(false)
    expect(hermesVisionProvider("anthropic")?.defaultModel).toBe("claude-haiku-4-5-20251001")
    expect(hermesVisionProvider("claude-code")?.name).toBe("anthropic")
    expect(hermesVisionProvider("codex")?.name).toBe("openai-codex")
    expect(hermesVisionProvider("grok")?.name).toBe("xai")
    expect(hermesVisionProvider("zai")?.defaultModel).toBe("glm-5.3-flash")
    expect(hermesVisionProvider("xiaomi")?.defaultModel).toBe("mimo-v2.5")
    expect(hermesVisionProvider("google")?.name).toBe("gemini")
    expect(hermesVisionProvider("gemini")?.wire).toBe("gemini")
    expect(hermesVisionProvider("custom")?.baseUrl).toBe("")
    expect(hermesVisionProvider("nope-prov")).toBeUndefined()
  })

  test("#given magic bytes #when sniffed #then png/jpeg/gif/webp/bmp/heic classify and garbage does not", () => {
    expect(sniffHermesImageMime(pngBytes())).toBe("image/png")
    expect(sniffHermesImageMime(jpegBytes())).toBe("image/jpeg")
    expect(sniffHermesImageMime(new TextEncoder().encode("GIF89a......"))).toBe("image/gif")
    expect(sniffHermesImageMime(new TextEncoder().encode("BM......"))).toBe("image/bmp")
    expect(sniffHermesImageMime(heicBytes())).toBe("image/heic")
    expect(sniffHermesImageMime(new TextEncoder().encode("not an image at all"))).toBeUndefined()
  })

  test("#given region shapes #when normalized and clamped #then array/object/mixed forms resolve and zero-area refuses", () => {
    expect(normalizeHermesVisionRegion([10, 20, 110, 70])).toEqual({ ok: true, region: { x: 10, y: 20, width: 100, height: 50, x2: 110, y2: 70 } })
    expect(normalizeHermesVisionRegion({ x: 5, y: 6, w: 30, h: 40 })).toEqual({ ok: true, region: { x: 5, y: 6, width: 30, height: 40, x2: 35, y2: 46 } })
    expect(normalizeHermesVisionRegion({ x: 5, y: 6, width: 30, height: 40 })).toEqual({ ok: true, region: { x: 5, y: 6, width: 30, height: 40, x2: 35, y2: 46 } })
    expect(normalizeHermesVisionRegion({ x1: 1, y1: 2, x2: 9, y2: 8 })).toEqual({ ok: true, region: { x: 1, y: 2, width: 8, height: 6, x2: 9, y2: 8 } })
    expect(normalizeHermesVisionRegion({ x: 5, y: 6, width: 30, y2: 99 })).toEqual({ ok: true, region: { x: 5, y: 6, width: 30, height: 93, x2: 35, y2: 99 } })
    expect(normalizeHermesVisionRegion([1, 2, 3]).ok).toBe(false)
    expect(normalizeHermesVisionRegion([50, 50, 50, 90]).ok).toBe(false)
    expect(normalizeHermesVisionRegion([-1, 0, 10, 10]).ok).toBe(false)
    expect(normalizeHermesVisionRegion("region").ok).toBe(false)
    expect(normalizeHermesVisionRegion({ x: 1 }).ok).toBe(false)
    expect(normalizeHermesVisionRegion([0, 0, Number.NaN, 5]).ok).toBe(false)
    const clamped = clampHermesVisionRegion({ x: 90, y: 40, width: 60, height: 50, x2: 150, y2: 90 }, 100, 50)
    expect(clamped).toEqual({ ok: true, region: { x: 90, y: 40, width: 10, height: 10, x2: 100, y2: 50 } })
    expect(clampHermesVisionRegion({ x: 200, y: 0, width: 100, height: 10, x2: 300, y2: 10 }, 100, 50).ok).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// Vision: provider adapters over the injected fetcher
// ---------------------------------------------------------------------------

describe("hermes-vision-analyze service", () => {
  test("#given a data URL png #when openrouter analyzes #then POST chat/completions, bearer-only secret, image_url data part", async () => {
    const { fetcher, calls } = countingFetcher(() => ({ status: 200, json: chatJson("a red square on white") }))
    const service = createHermesVisionAnalyzeService({ fetcher, resolveSecret: resolveAll })
    const result = await service.analyze({ image_url: dataUrl(pngBytes(), "image/png"), question: "what color?", provider: "openrouter", model: "test/vision-1" })
    expect(result.success).toBe(true)
    expect(result.analysis).toBe("a red square on white")
    expect(result.provider).toBe("openrouter")
    expect(result.model).toBe("test/vision-1")
    expect(result.mime_type).toBe("image/png")
    expect(result.image_size_bytes).toBe(pngBytes().length)
    expectNoSentinel(result)
    expect(calls).toHaveLength(1)
    expect(calls[0]?.url).toBe("https://openrouter.ai/api/v1/chat/completions")
    expect(calls[0]?.method).toBe("POST")
    expect(calls[0]?.headers["Authorization"]).toBe(`Bearer ${SENTINEL}`)
    expectCleanCall(calls[0]!)
    const body = calls[0]?.body as Record<string, unknown>
    expect(body["model"]).toBe("test/vision-1")
    expect(body["temperature"]).toBe(0.1)
    const parts = chatContentParts(body)
    expect(String(parts[0]?.["text"])).toContain("what color?")
    expect(parts[1]?.["type"]).toBe("image_url")
    const imageUrlPart = parts[1]?.["image_url"] as Record<string, unknown>
    expect(String(imageUrlPart["url"]).startsWith("data:image/png;base64,")).toBe(true)
    // execute alias reaches the same path
    const again = await service.execute({ image_url: dataUrl(pngBytes(), "image/png"), question: "again?", provider: "openrouter", model: "test/vision-1" })
    expect(again.success).toBe(true)
    expect(calls).toHaveLength(2)
  })

  test("#given a local path #when the stub loader returns jpeg bytes #then loader seam is used and zai default model applies; absent loader refuses by dep name", async () => {
    const loadedPaths: string[] = []
    const { fetcher, calls } = countingFetcher(() => ({ status: 200, json: chatJson("zai sees jpeg") }))
    const service = createHermesVisionAnalyzeService({
      fetcher,
      resolveSecret: resolveAll,
      loadImage: async (path) => {
        loadedPaths.push(path)
        return { bytes: jpegBytes(), width: 100, height: 50 }
      },
    })
    const result = await service.analyze({ image_url: "/tmp/pic.jpg", question: "q", provider: "zai" })
    expect(result.success).toBe(true)
    expect(result.model).toBe("glm-5.3-flash")
    expect(loadedPaths).toEqual(["/tmp/pic.jpg"])
    expect(calls[0]?.url).toBe("https://api.z.ai/api/paas/v4/chat/completions")
    expect(calls[0]?.headers["Authorization"]).toBe(`Bearer ${SENTINEL}`)

    const noLoader = countingFetcher(() => ({ status: 200, json: chatJson("never") }))
    const bare = createHermesVisionAnalyzeService({ fetcher: noLoader.fetcher, resolveSecret: resolveAll })
    const refused = await bare.analyze({ image_url: "/tmp/pic.jpg", question: "q", provider: "zai" })
    expect(refused.success).toBe(false)
    expect(refused.code).toBe("hermes_vision_image_loader_missing")
    expect(refused.missingDep).toBe("hermes-vision-image-loader")
    expect(noLoader.calls).toHaveLength(0)
    expectNoSentinel(refused)
  })

  test("#given a remote https image #when anthropic analyzes #then SSRF-checked download via fetcher, then messages wire with base64 source", async () => {
    const { fetcher, calls } = countingFetcher((call) =>
      call.method === "GET" ? { status: 200, bytes: pngBytes() } : { status: 200, json: anthropicJson("anthropic sees png") },
    )
    const service = createHermesVisionAnalyzeService({ fetcher, resolveSecret: resolveAll })
    const result = await service.analyze({ image_url: "https://images.example/pic.png", question: "describe", provider: "anthropic" })
    expect(result.success).toBe(true)
    expect(result.analysis).toBe("anthropic sees png")
    expect(result.model).toBe("claude-haiku-4-5-20251001")
    expectNoSentinel(result)
    expect(calls).toHaveLength(2)
    expect(calls[0]?.method).toBe("GET")
    expect(calls[0]?.url).toBe("https://images.example/pic.png")
    expect(calls[0]?.headers["Accept"]).toContain("image/*")
    expect(calls[0]?.headers["Authorization"]).toBeUndefined()
    expect(calls[1]?.url).toBe("https://api.anthropic.com/v1/messages")
    expect(calls[1]?.method).toBe("POST")
    expect(calls[1]?.headers["x-api-key"]).toBe(SENTINEL)
    expect(calls[1]?.headers["anthropic-version"]).toBe("2023-06-01")
    expectCleanCall(calls[1]!)
    const body = calls[1]?.body as Record<string, unknown>
    const messages = body["messages"] as Array<Record<string, unknown>>
    const content = messages[0]?.["content"] as Array<Record<string, unknown>>
    const imagePart = content[1]
    expect(imagePart?.["type"]).toBe("image")
    const source = imagePart?.["source"] as Record<string, unknown>
    expect(source["type"]).toBe("base64")
    expect(source["media_type"]).toBe("image/png")
    expect(decodeB64(source["data"])).toEqual(pngBytes())
  })

  test("#given a remote download HTTP failure #when analyzed #then download refusal, no provider call, no throw", async () => {
    const { fetcher, calls } = countingFetcher(() => ({ status: 404, text: "missing" }))
    const service = createHermesVisionAnalyzeService({ fetcher, resolveSecret: resolveAll })
    const result = await service.analyze({ image_url: "https://images.example/gone.png", question: "q", provider: "openrouter", model: "m" })
    expect(result.success).toBe(false)
    expect(result.code).toBe("vision_download_failed")
    expect(result.status).toBe(404)
    expect(calls).toHaveLength(1)
    expectNoSentinel(result)
  })

  test("#given responses and gemini wires #when openai-codex, xai alias, and google alias run #then each wire shape and auth header lands", async () => {
    const codex = countingFetcher(() => ({ status: 200, json: { output_text: "codex sees it" } }))
    const codexService = createHermesVisionAnalyzeService({ fetcher: codex.fetcher, resolveSecret: resolveAll })
    const codexResult = await codexService.analyze({ image_url: dataUrl(jpegBytes(), "image/jpeg"), question: "q", provider: "openai-codex", model: "codex-vision-1" })
    expect(codexResult.success).toBe(true)
    expect(codexResult.analysis).toBe("codex sees it")
    expect(codex.calls[0]?.url).toBe("https://chatgpt.com/backend-api/codex/responses")
    expect(codex.calls[0]?.headers["Authorization"]).toBe(`Bearer ${SENTINEL}`)
    const codexBody = codex.calls[0]?.body as Record<string, unknown>
    const codexInput = codexBody["input"] as Array<Record<string, unknown>>
    const codexContent = codexInput[0]?.["content"] as Array<Record<string, unknown>>
    expect(codexContent[1]?.["type"]).toBe("input_image")
    expect(String((codexContent[1]?.["image_url"] as string)).startsWith("data:image/jpeg;base64,")).toBe(true)

    const xai = countingFetcher(() => ({ status: 200, json: { output: [{ content: [{ type: "output_text", text: "grok sees it" }] }] } }))
    const xaiService = createHermesVisionAnalyzeService({ fetcher: xai.fetcher, resolveSecret: resolveAll })
    const xaiResult = await xaiService.analyze({ image_url: dataUrl(pngBytes(), "image/png"), question: "q", provider: "grok", model: "grok-vision" })
    expect(xaiResult.success).toBe(true)
    expect(xaiResult.provider).toBe("xai")
    expect(xaiResult.analysis).toBe("grok sees it")
    expect(xai.calls[0]?.url).toBe("https://api.x.ai/v1/responses")

    const gem = countingFetcher(() => ({ status: 200, json: geminiJson("gemini sees it") }))
    const gemService = createHermesVisionAnalyzeService({ fetcher: gem.fetcher, resolveSecret: resolveAll })
    const gemResult = await gemService.analyze({ image_url: dataUrl(pngBytes(), "image/png"), question: "q", provider: "google", model: "gemini-test" })
    expect(gemResult.success).toBe(true)
    expect(gemResult.provider).toBe("gemini")
    expect(gemResult.analysis).toBe("gemini sees it")
    expect(gem.calls[0]?.url).toBe("https://generativelanguage.googleapis.com/v1beta/models/gemini-test:generateContent")
    expect(gem.calls[0]?.headers["x-goog-api-key"]).toBe(SENTINEL)
    expect(gem.calls[0]?.headers["Authorization"]).toBeUndefined()
    const gemBody = gem.calls[0]?.body as Record<string, unknown>
    const gemContents = gemBody["contents"] as Array<Record<string, unknown>>
    const gemParts = gemContents[0]?.["parts"] as Array<Record<string, unknown>>
    const inline = gemParts[1]?.["inlineData"] as Record<string, unknown>
    expect(inline["mimeType"]).toBe("image/png")
    expect(decodeB64(inline["data"])).toEqual(pngBytes())
    expectCleanCall(gem.calls[0]!)
  })

  test("#given auto routing #when only the nous ref resolves #then openrouter is tried first and nous wins; no resolver refuses with the first ref", async () => {
    const { resolveSecret, refs } = resolverFor({ "env:NOUS_API_KEY": SENTINEL })
    const { fetcher, calls } = countingFetcher(() => ({ status: 200, json: chatJson("nous auto") }))
    const service = createHermesVisionAnalyzeService({ fetcher, resolveSecret })
    const result = await service.analyze({ image_url: dataUrl(pngBytes(), "image/png"), question: "q", model: "auto-vision" })
    expect(result.success).toBe(true)
    expect(result.provider).toBe("nous")
    expect(refs[0]).toBe("env:OPENROUTER_API_KEY")
    expect(refs).toContain("env:NOUS_API_KEY")
    expect(calls[0]?.url).toBe("https://inference-api.nousresearch.com/v1/chat/completions")

    const bare = countingFetcher(() => ({ status: 200, json: chatJson("never") }))
    const noResolver = createHermesVisionAnalyzeService({ fetcher: bare.fetcher })
    const refused = await noResolver.analyze({ image_url: dataUrl(pngBytes(), "image/png"), question: "q", model: "auto-vision" })
    expect(refused.code).toBe("missing_credential_ref")
    expect(refused.missingRef).toBe("env:OPENROUTER_API_KEY")
    expect(bare.calls).toHaveLength(0)

    const none = countingFetcher(() => ({ status: 200, json: chatJson("never") }))
    const noneService = createHermesVisionAnalyzeService({ fetcher: none.fetcher, resolveSecret: resolveNone })
    const noneRefused = await noneService.analyze({ image_url: dataUrl(pngBytes(), "image/png"), question: "q", model: "auto-vision" })
    expect(noneRefused.code).toBe("missing_credential_ref")
    expect(none.calls).toHaveLength(0)
    expectNoSentinel(refused)
    expectNoSentinel(noneRefused)
  })

  test("#given explicit providers #when credentials are missing, custom refs, or custom base_url #then exact ref refusals and per-call base override land", async () => {
    const { fetcher, calls } = countingFetcher(() => ({ status: 200, json: chatJson("custom ref ok") }))
    const noResolver = createHermesVisionAnalyzeService({ fetcher })
    const missing = await noResolver.analyze({ image_url: dataUrl(pngBytes(), "image/png"), question: "q", provider: "openrouter", model: "m" })
    expect(missing.code).toBe("missing_credential_ref")
    expect(missing.missingRef).toBe("env:OPENROUTER_API_KEY")
    expect(calls).toHaveLength(0)

    const { resolveSecret, refs } = resolverFor({ "file:/vault/or.token": SENTINEL })
    const customRef = createHermesVisionAnalyzeService({ fetcher, resolveSecret, secretRefs: { openrouter: "file:/vault/or.token" } })
    const ok = await customRef.analyze({ image_url: dataUrl(pngBytes(), "image/png"), question: "q", provider: "openrouter", model: "m" })
    expect(ok.success).toBe(true)
    expect(refs).toContain("file:/vault/or.token")
    expect(calls[0]?.headers["Authorization"]).toBe(`Bearer ${SENTINEL}`)

    const custom = countingFetcher(() => ({ status: 200, json: chatJson("local vision") }))
    const customService = createHermesVisionAnalyzeService({ fetcher: custom.fetcher, resolveSecret: resolveAll })
    const noBase = await customService.analyze({ image_url: dataUrl(pngBytes(), "image/png"), question: "q", provider: "custom", model: "llava" })
    expect(noBase.code).toBe("vision_provider_base_url_missing")
    expect(custom.calls).toHaveLength(0)
    const withBase = await customService.analyze({ image_url: dataUrl(pngBytes(), "image/png"), question: "q", provider: "custom", model: "llava", base_url: "http://127.0.0.1:11434/v1" })
    expect(withBase.success).toBe(true)
    expect(custom.calls[0]?.url).toBe("http://127.0.0.1:11434/v1/chat/completions")
    expectNoSentinel(missing)
    expectNoSentinel(noBase)
  })

  test("#given provider HTTP errors #when billing, capability, and empty-then-retry responses land #then classified codes, scrubbed text, one empty retry", async () => {
    const billing = countingFetcher(() => ({ status: 402, json: { error: { message: `payment required for Bearer ${SENTINEL}` } } }))
    const billingService = createHermesVisionAnalyzeService({ fetcher: billing.fetcher, resolveSecret: resolveAll })
    const billingResult = await billingService.analyze({ image_url: dataUrl(pngBytes(), "image/png"), question: "q", provider: "openrouter", model: "m" })
    expect(billingResult.code).toBe("vision_provider_billing_refused")
    expect(String(billingResult.error)).toContain("[redacted]")
    expectNoSentinel(billingResult)

    const capability = countingFetcher(() => ({ status: 400, json: { error: { message: "model does not support image input" } } }))
    const capService = createHermesVisionAnalyzeService({ fetcher: capability.fetcher, resolveSecret: resolveAll })
    const capResult = await capService.analyze({ image_url: dataUrl(pngBytes(), "image/png"), question: "q", provider: "openrouter", model: "m" })
    expect(capResult.code).toBe("vision_provider_capability_refused")
    expectNoSentinel(capResult)

    const retry = countingFetcher((_call, n) => (n === 1 ? { status: 200, json: chatJson("") } : { status: 200, json: chatJson("second try worked") }))
    const retryService = createHermesVisionAnalyzeService({ fetcher: retry.fetcher, resolveSecret: resolveAll })
    const retryResult = await retryService.analyze({ image_url: dataUrl(pngBytes(), "image/png"), question: "q", provider: "openrouter", model: "m" })
    expect(retryResult.success).toBe(true)
    expect(retryResult.analysis).toBe("second try worked")
    expect(retry.calls).toHaveLength(2)

    const empty = countingFetcher(() => ({ status: 200, json: chatJson("") }))
    const emptyService = createHermesVisionAnalyzeService({ fetcher: empty.fetcher, resolveSecret: resolveAll })
    const emptyResult = await emptyService.analyze({ image_url: dataUrl(pngBytes(), "image/png"), question: "q", provider: "openrouter", model: "m" })
    expect(emptyResult.code).toBe("vision_provider_bad_response")
    expect(empty.calls).toHaveLength(2)
  })

  test("#given deepinfra without a model #when the live catalog is empty or carries a vision+chat row #then refusal or discovered model, never a guess", async () => {
    const empty = countingFetcher(() => ({ status: 200, json: { data: [] } }))
    const emptyService = createHermesVisionAnalyzeService({ fetcher: empty.fetcher, resolveSecret: resolveAll })
    const emptyResult = await emptyService.analyze({ image_url: dataUrl(pngBytes(), "image/png"), question: "q", provider: "deepinfra" })
    expect(emptyResult.code).toBe("vision_provider_catalog_empty")
    expect(empty.calls).toHaveLength(1)
    expect(empty.calls[0]?.method).toBe("GET")
    expect(empty.calls[0]?.url).toBe("https://api.deepinfra.com/v1/openai/models")
    expect(empty.calls[0]?.headers["Authorization"]).toBe(`Bearer ${SENTINEL}`)

    const dynamic = countingFetcher((call, n) =>
      n === 1
        ? { status: 200, json: { data: [{ id: "text-only", tags: ["chat"] }, { id: "vision-chat-model", metadata: { tags: ["vision", "chat"] } }] } }
        : { status: 200, json: chatJson(String((call.body as Record<string, unknown>)["model"])) },
    )
    const dynService = createHermesVisionAnalyzeService({ fetcher: dynamic.fetcher, resolveSecret: resolveAll })
    const dynResult = await dynService.analyze({ image_url: dataUrl(pngBytes(), "image/png"), question: "q", provider: "deepinfra" })
    expect(dynResult.success).toBe(true)
    expect(dynResult.model).toBe("vision-chat-model")
    expect(dynResult.analysis).toBe("vision-chat-model")
    expect(dynamic.calls).toHaveLength(2)
  })

  test("#given unsupported image bytes #when materialized #then exact mime refusals before any provider call", async () => {
    const { fetcher, calls } = countingFetcher(() => ({ status: 200, json: chatJson("never") }))
    const service = createHermesVisionAnalyzeService({ fetcher, resolveSecret: resolveAll })
    const bmp = await service.analyze({ image_url: dataUrl(new TextEncoder().encode("BM......"), "image/bmp"), question: "q", provider: "openrouter", model: "m" })
    expect(bmp.code).toBe("vision_image_unsupported_media_type")
    expect(String(bmp.error)).toContain("image/bmp")
    const heic = await service.analyze({ image_url: dataUrl(heicBytes(), "image/heic"), question: "q", provider: "openrouter", model: "m" })
    expect(heic.code).toBe("vision_image_unsupported_media_type")
    expect(String(heic.error)).toContain("image/heic")
    const plain = await service.analyze({ image_url: "data:image/png,abc", question: "q", provider: "openrouter", model: "m" })
    expect(plain.code).toBe("vision_data_url_unsupported")
    const garbageService = createHermesVisionAnalyzeService({
      fetcher,
      resolveSecret: resolveAll,
      loadImage: async () => ({ bytes: new TextEncoder().encode("garbage bytes here"), mimeType: "image/png" }),
    })
    const garbage = await garbageService.analyze({ image_url: "/tmp/fake.png", question: "q", provider: "openrouter", model: "m" })
    expect(garbage.code).toBe("vision_image_unsupported_media_type")
    expect(calls).toHaveLength(0)
    expectNoSentinel(bmp)
    expectNoSentinel(heic)
  })

  test("#given missing image or question #when analyzed #then required-field refusals with no fetcher traffic", async () => {
    const { fetcher, calls } = countingFetcher(() => ({ status: 200, json: chatJson("never") }))
    const service = createHermesVisionAnalyzeService({ fetcher, resolveSecret: resolveAll })
    expect((await service.analyze({ question: "q" })).code).toBe("vision_image_required")
    expect((await service.analyze({ image_url: dataUrl(pngBytes(), "image/png") })).code).toBe("vision_question_required")
    expect((await service.analyze({ image_url: dataUrl(pngBytes(), "image/png"), question: "q", provider: "nope-prov", model: "m" })).code).toBe("vision_provider_unknown")
    expect(calls).toHaveLength(0)
  })

  test("#given missing fetcher dep #when remote download or provider call is needed #then exact dep-name refusal", async () => {
    const remoteService = createHermesVisionAnalyzeService({ resolveSecret: resolveAll })
    const remote = await remoteService.analyze({ image_url: "https://images.example/pic.png", question: "q", provider: "openrouter", model: "m" })
    expect(remote.code).toBe("hermes_vision_fetcher_missing")
    expect(remote.missingDep).toBe("hermes-vision-fetcher")
    const dataService = createHermesVisionAnalyzeService({ resolveSecret: resolveAll })
    const dataResult = await dataService.analyze({ image_url: dataUrl(pngBytes(), "image/png"), question: "q", provider: "openrouter", model: "m" })
    expect(dataResult.code).toBe("hermes_vision_fetcher_missing")
    expect(dataResult.missingDep).toBe("hermes-vision-fetcher")
    expectNoSentinel(remote)
  })
})

// ---------------------------------------------------------------------------
// Vision: SSRF floor + region end-to-end
// ---------------------------------------------------------------------------

describe("hermes-vision-analyze SSRF and regions", () => {
  const ssrfCases: Array<[string, string]> = [
    ["http://169.254.169.254/latest/meta-data.png", "extract_metadata_refused"],
    ["https://192.168.1.10/pic.png", "extract_private_refused"],
    ["https://10.0.0.5/pic.png", "extract_private_refused"],
    ["http://127.0.0.1/pic.png", "extract_loopback_refused"],
    ["http://localhost/pic.png", "extract_loopback_refused"],
    ["https://user:pass@images.example/pic.png", "extract_secret_url_refused"],
  ]
  for (const [url, code] of ssrfCases) {
    test(`#given SSRF target ${url} #when analyzed #then ${code} with zero fetcher calls`, async () => {
      const { fetcher, calls } = countingFetcher(() => ({ status: 200, bytes: pngBytes() }))
      const service = createHermesVisionAnalyzeService({ fetcher, resolveSecret: resolveAll })
      const result = await service.analyze({ image_url: url, question: "q", provider: "openrouter", model: "m" })
      expect(result.success).toBe(false)
      expect(result.code).toBe(code)
      expect(calls).toHaveLength(0)
      expectNoSentinel(result)
    })
  }

  test("#given loopback allowed #when a loopback image downloads #then success; metadata stays refused even then", async () => {
    const { fetcher, calls } = countingFetcher((call) =>
      call.method === "GET" ? { status: 200, bytes: pngBytes() } : { status: 200, json: chatJson("loopback ok") },
    )
    const service = createHermesVisionAnalyzeService({ fetcher, resolveSecret: resolveAll, allowLoopbackMedia: true })
    const ok = await service.analyze({ image_url: "http://127.0.0.1:8080/pic.png", question: "q", provider: "openrouter", model: "m" })
    expect(ok.success).toBe(true)
    expect(calls[0]?.url).toBe("http://127.0.0.1:8080/pic.png")
    const before = calls.length
    const meta = await service.analyze({ image_url: "http://169.254.169.254/pic.png", question: "q", provider: "openrouter", model: "m" })
    expect(meta.code).toBe("extract_metadata_refused")
    expect(calls).toHaveLength(before)
  })

  test("#given a valid region plus cropper #when analyzed #then clamped crop bytes reach the provider and scale_note discloses the crop", async () => {
    const cropRegions: unknown[] = []
    const { fetcher, calls } = countingFetcher(() => ({ status: 200, json: anthropicJson("small text says hello") }))
    const service = createHermesVisionAnalyzeService({
      fetcher,
      resolveSecret: resolveAll,
      loadImage: async () => ({ bytes: pngBytes(), width: 100, height: 50 }),
      cropImage: async (input) => {
        cropRegions.push(input.region)
        return { bytes: jpegBytes(), mimeType: "image/jpeg", width: 10, height: 10 }
      },
    })
    const result = await service.analyze({ image_url: "/tmp/big.png", question: "read it", provider: "anthropic", region: [90, 40, 150, 90] })
    expect(result.success).toBe(true)
    expect(result.cropped).toBe(true)
    expect(result.region).toEqual({ x: 90, y: 40, width: 10, height: 10, x2: 100, y2: 50 })
    expect(String(result.scale_note)).toContain("cropped region")
    expect(String(result.scale_note)).toContain("(90, 40)")
    expect(cropRegions).toEqual([{ x: 90, y: 40, width: 10, height: 10, x2: 100, y2: 50 }])
    const body = calls[0]?.body as Record<string, unknown>
    const messages = body["messages"] as Array<Record<string, unknown>>
    const content = messages[0]?.["content"] as Array<Record<string, unknown>>
    const source = content[1]?.["source"] as Record<string, unknown>
    expect(source["media_type"]).toBe("image/jpeg")
    expect(decodeB64(source["data"])).toEqual(jpegBytes())
    expectNoSentinel(result)
  })

  test("#given region refusals #when shape invalid, zero-area after clamp, or cropper throws #then vision_region codes and no provider call", async () => {
    let loaderCalls = 0
    let cropCalls = 0
    const { fetcher, calls } = countingFetcher(() => ({ status: 200, json: anthropicJson("never") }))
    const service = createHermesVisionAnalyzeService({
      fetcher,
      resolveSecret: resolveAll,
      loadImage: async () => {
        loaderCalls += 1
        return { bytes: pngBytes(), width: 100, height: 50 }
      },
      cropImage: async () => {
        cropCalls += 1
        return jpegBytes()
      },
    })
    const shape = await service.analyze({ image_url: "/tmp/big.png", question: "q", provider: "anthropic", region: [0, 0, 0, 10] })
    expect(shape.code).toBe("vision_region_invalid")
    expect(loaderCalls).toBe(0)
    const outside = await service.analyze({ image_url: "/tmp/big.png", question: "q", provider: "anthropic", region: [200, 200, 300, 300] })
    expect(outside.code).toBe("vision_region_invalid")
    expect(String(outside.error)).toContain("zero area")
    expect(cropCalls).toBe(0)
    expect(calls).toHaveLength(0)

    const throwing = createHermesVisionAnalyzeService({
      fetcher,
      resolveSecret: resolveAll,
      loadImage: async () => ({ bytes: pngBytes(), width: 100, height: 50 }),
      cropImage: async () => {
        throw new Error("crop boom")
      },
    })
    const cropFail = await throwing.analyze({ image_url: "/tmp/big.png", question: "q", provider: "anthropic", region: { x: 0, y: 0, w: 10, h: 10 } })
    expect(cropFail.code).toBe("vision_region_crop_failed")
    expect(String(cropFail.error)).toContain("crop boom")
    expect(calls).toHaveLength(0)
  })

  test("#given a valid region without a cropper #when analyzed #then full image is sent, cropped=false, and the note does not claim a crop", async () => {
    const { fetcher, calls } = countingFetcher(() => ({ status: 200, json: anthropicJson("full image answer") }))
    const service = createHermesVisionAnalyzeService({
      fetcher,
      resolveSecret: resolveAll,
      loadImage: async () => ({ bytes: pngBytes(), width: 100, height: 50 }),
    })
    const result = await service.analyze({ image_url: "/tmp/big.png", question: "q", provider: "anthropic", region: [10, 10, 40, 30] })
    expect(result.success).toBe(true)
    expect(result.cropped).toBe(false)
    expect(result.region).toEqual({ x: 10, y: 10, width: 30, height: 20, x2: 40, y2: 30 })
    expect(String(result.scale_note)).toContain("no pixel cropper")
    expect(String(result.scale_note)).not.toContain("was performed on a cropped")
    const body = calls[0]?.body as Record<string, unknown>
    const messages = body["messages"] as Array<Record<string, unknown>>
    const content = messages[0]?.["content"] as Array<Record<string, unknown>>
    expect(String(content[0]?.["text"])).toContain("no pixel cropper")
  })
})

// ---------------------------------------------------------------------------
// Video: pure helpers
// ---------------------------------------------------------------------------

describe("hermes-video-analyze pure helpers", () => {
  test("#given mime extensions and durations #when sampled #then Hermes mime map and uniform timestamps hold", () => {
    expect(hermesVideoMimeForSource("clip.MP4?token=1")).toBe("video/mp4")
    expect(hermesVideoMimeForSource("/tmp/clip.mov")).toBe("video/mov")
    expect(hermesVideoMimeForSource("/tmp/clip.mkv")).toBe("video/mp4")
    expect(hermesVideoMimeForSource("/tmp/clip.webm#t=3")).toBe("video/webm")
    expect(hermesVideoMimeForSource("noext")).toBeUndefined()
    expect(hermesVideoSampleTimestamps(10)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9])
    expect(hermesVideoSampleTimestamps(0)).toEqual([0])
    expect(hermesVideoSampleTimestamps(0.5)).toEqual([0])
    const capped = hermesVideoSampleTimestamps(100, 24)
    expect(capped).toHaveLength(24)
    expect(capped[0]).toBe(0)
    expect(capped[23]).toBe(95.833)
    expect(isHermesVideoUnsupportedError("Codex Responses does not support video_url input")).toBe(true)
    expect(isHermesVideoUnsupportedError("model does not support video input")).toBe(true)
    expect(isHermesVideoUnsupportedError("all good")).toBe(false)
  })

  test("#given unordered frame analyses #when merged #then sorted transcript, normalized consecutive dedupe, m:ss stamps", () => {
    const merged = mergeHermesVideoFrameAnalyses([
      { timestampSeconds: 65, analysis: "  Outro  scene " },
      { timestampSeconds: 0, analysis: "Opening title" },
      { timestampSeconds: 5, analysis: "opening   TITLE" },
      { timestampSeconds: 30, analysis: "   " },
    ])
    expect(merged.transcript).toHaveLength(2)
    expect(merged.transcript[0]).toEqual({ timestampSeconds: 0, timestamp_seconds: 0, timestamp: "0:00", analysis: "Opening title", repeats: 2 })
    expect(merged.transcript[1]?.["timestamp"]).toBe("1:05")
    expect(merged.transcript[1]?.["analysis"]).toBe("Outro  scene")
    expect(merged.analysis).toBe("[0:00] Opening title\n[1:05] Outro  scene")
    expect(mergeHermesVideoFrameAnalyses([])).toEqual({ transcript: [], analysis: "" })
  })
})

// ---------------------------------------------------------------------------
// Video: native lane
// ---------------------------------------------------------------------------

describe("hermes-video-analyze native lane", () => {
  test("#given a remote mp4 #when openrouter analyzes natively #then bytes download under SSRF, then video_url data part posts", async () => {
    const { fetcher, calls } = countingFetcher((call) =>
      call.method === "GET" && call.url === "https://cdn.example/clip.mp4"
        ? { status: 200, bytes: videoBytes() }
        : { status: 200, json: chatJson("a dog runs across a field") },
    )
    const service = createHermesVideoAnalyzeService({ fetcher: fetcher as HermesVideoHttpFetcher, resolveSecret: resolveAll })
    const result = await service.analyze({ video_url: "https://cdn.example/clip.mp4", question: "what happens?", provider: "openrouter", model: "vid-1" })
    expect(result.success).toBe(true)
    expect(result.analysis).toBe("a dog runs across a field")
    expect(result.mode).toBe("native-video")
    expect(result.provider).toBe("openrouter")
    expect(result.mime_type).toBe("video/mp4")
    expect(result.video_size_bytes).toBe(videoBytes().length)
    expectNoSentinel(result)
    expect(calls).toHaveLength(2)
    expect(calls[0]?.method).toBe("GET")
    expect(calls[0]?.url).toBe("https://cdn.example/clip.mp4")
    expect(calls[0]?.headers["Accept"]).toContain("video/*")
    expect(calls[0]?.headers["Authorization"]).toBeUndefined()
    expect(calls[1]?.method).toBe("POST")
    expect(calls[1]?.url).toBe("https://openrouter.ai/api/v1/chat/completions")
    expect(calls[1]?.headers["Authorization"]).toBe(`Bearer ${SENTINEL}`)
    expectCleanCall(calls[1]!)
    const parts = chatContentParts(calls[1]?.body)
    expect(String(parts[0]?.["text"])).toContain("what happens?")
    expect(String(parts[0]?.["text"])).toContain("motion")
    expect(parts[1]?.["type"]).toBe("video_url")
    const videoPart = parts[1]?.["video_url"] as Record<string, unknown>
    const urlValue = String(videoPart["url"])
    expect(urlValue.startsWith("data:video/mp4;base64,")).toBe(true)
    expect(decodeB64(urlValue.slice("data:video/mp4;base64,".length))).toEqual(videoBytes())
  })

  test("#given a local webm via loader #when gemini analyzes #then file path stripped, inlineData carries the bytes; absent loader refuses by name", async () => {
    const loadedPaths: string[] = []
    const { fetcher, calls } = countingFetcher(() => ({ status: 200, json: geminiJson("gemini video answer") }))
    const service = createHermesVideoAnalyzeService({
      fetcher: fetcher as HermesVideoHttpFetcher,
      resolveSecret: resolveAll,
      loadVideo: async (path) => {
        loadedPaths.push(path)
        return { bytes: videoBytes(), mimeType: "video/webm" }
      },
    })
    const result = await service.analyze({ video_url: "file:///tmp/clip.webm", question: "q", provider: "gemini", model: "gemini-vid" })
    expect(result.success).toBe(true)
    expect(result.analysis).toBe("gemini video answer")
    expect(loadedPaths).toEqual(["/tmp/clip.webm"])
    expect(calls[0]?.url).toBe("https://generativelanguage.googleapis.com/v1beta/models/gemini-vid:generateContent")
    expect(calls[0]?.headers["x-goog-api-key"]).toBe(SENTINEL)
    const body = calls[0]?.body as Record<string, unknown>
    const contents = body["contents"] as Array<Record<string, unknown>>
    const parts = contents[0]?.["parts"] as Array<Record<string, unknown>>
    const inline = parts[1]?.["inlineData"] as Record<string, unknown>
    expect(inline["mimeType"]).toBe("video/webm")
    expect(decodeB64(inline["data"])).toEqual(videoBytes())

    const bare = countingFetcher(() => ({ status: 200, json: geminiJson("never") }))
    const noLoader = createHermesVideoAnalyzeService({ fetcher: bare.fetcher as HermesVideoHttpFetcher, resolveSecret: resolveAll })
    const refused = await noLoader.analyze({ video_url: "/tmp/clip.webm", question: "q", provider: "gemini", model: "gemini-vid" })
    expect(refused.code).toBe("hermes_video_loader_missing")
    expect(refused.missingDep).toBe("hermes-video-loader")
    expect(bare.calls).toHaveLength(0)
  })

  test("#given data URL videos #when gemini and openrouter analyze #then decoded bytes reach the wire; unsupported mime refuses", async () => {
    const gem = countingFetcher(() => ({ status: 200, json: geminiJson("data gemini") }))
    const gemService = createHermesVideoAnalyzeService({ fetcher: gem.fetcher as HermesVideoHttpFetcher, resolveSecret: resolveAll })
    const gemResult = await gemService.analyze({ video_url: dataUrl(videoBytes(), "video/mp4"), question: "q", provider: "gemini", model: "gemini-vid" })
    expect(gemResult.success).toBe(true)
    expect(gemResult.video_size_bytes).toBe(videoBytes().length)
    const gemBody = gem.calls[0]?.body as Record<string, unknown>
    const gemContents = gemBody["contents"] as Array<Record<string, unknown>>
    const gemParts = gemContents[0]?.["parts"] as Array<Record<string, unknown>>
    const inline = gemParts[1]?.["inlineData"] as Record<string, unknown>
    expect(inline["data"]).toBe(b64(videoBytes()))
    expect(inline["mimeType"]).toBe("video/mp4")

    const chat = countingFetcher(() => ({ status: 200, json: chatJson("data chat") }))
    const chatService = createHermesVideoAnalyzeService({ fetcher: chat.fetcher as HermesVideoHttpFetcher, resolveSecret: resolveAll })
    const chatResult = await chatService.analyze({ video_url: dataUrl(videoBytes(), "video/mp4"), question: "q", provider: "openrouter", model: "vid-1" })
    expect(chatResult.success).toBe(true)
    const parts = chatContentParts(chat.calls[0]?.body)
    const videoPart = parts[1]?.["video_url"] as Record<string, unknown>
    expect(String(videoPart["url"])).toBe(dataUrl(videoBytes(), "video/mp4"))

    const bad = countingFetcher(() => ({ status: 200, json: chatJson("never") }))
    const badService = createHermesVideoAnalyzeService({ fetcher: bad.fetcher as HermesVideoHttpFetcher, resolveSecret: resolveAll })
    const badResult = await badService.analyze({ video_url: dataUrl(videoBytes(), "image/png"), question: "q", provider: "openrouter", model: "vid-1" })
    expect(badResult.code).toBe("video_format_unsupported")
    expect(bad.calls).toHaveLength(0)
    expectNoSentinel(badResult)
  })

  test("#given SSRF video targets #when native analysis is requested #then metadata/private refused with zero calls; loopback allowed downloads", async () => {
    const meta = countingFetcher(() => ({ status: 200, bytes: videoBytes() }))
    const metaService = createHermesVideoAnalyzeService({ fetcher: meta.fetcher as HermesVideoHttpFetcher, resolveSecret: resolveAll })
    const metaResult = await metaService.analyze({ video_url: "https://169.254.169.254/clip.mp4", question: "q", provider: "openrouter", model: "vid-1" })
    expect(metaResult.code).toBe("extract_metadata_refused")
    expect(meta.calls).toHaveLength(0)

    const priv = countingFetcher(() => ({ status: 200, bytes: videoBytes() }))
    const privService = createHermesVideoAnalyzeService({ fetcher: priv.fetcher as HermesVideoHttpFetcher, resolveSecret: resolveAll })
    const privResult = await privService.analyze({ video_url: "https://10.0.0.5/clip.mp4", question: "q", provider: "openrouter", model: "vid-1" })
    expect(privResult.code).toBe("extract_private_refused")
    expect(priv.calls).toHaveLength(0)

    const loop = countingFetcher((call) => (call.method === "GET" ? { status: 200, bytes: videoBytes() } : { status: 200, json: chatJson("loopback video") }))
    const loopService = createHermesVideoAnalyzeService({ fetcher: loop.fetcher as HermesVideoHttpFetcher, resolveSecret: resolveAll, allowLoopbackMedia: true })
    const loopResult = await loopService.analyze({ video_url: "http://127.0.0.1:9000/clip.mp4", question: "q", provider: "openrouter", model: "vid-1" })
    expect(loopResult.success).toBe(true)
    expect(loop.calls[0]?.url).toBe("http://127.0.0.1:9000/clip.mp4")
  })

  test("#given missing fetcher, model, or unknown provider #when native analysis runs #then exact refusals and zero provider posts", async () => {
    const noFetcher = createHermesVideoAnalyzeService({ resolveSecret: resolveAll })
    const fetcherResult = await noFetcher.analyze({ video_url: "https://cdn.example/clip.mp4", question: "q", provider: "openrouter", model: "vid-1" })
    expect(fetcherResult.code).toBe("hermes_video_fetcher_missing")
    expect(fetcherResult.missingDep).toBe("hermes-video-fetcher")

    const { fetcher, calls } = countingFetcher(() => ({ status: 200, json: chatJson("never") }))
    const service = createHermesVideoAnalyzeService({ fetcher: fetcher as HermesVideoHttpFetcher, resolveSecret: resolveAll })
    const noModel = await service.analyze({ video_url: "https://cdn.example/clip.mp4", question: "q", provider: "openrouter" })
    expect(noModel.code).toBe("video_model_required")
    const unknown = await service.analyze({ video_url: "https://cdn.example/clip.mp4", question: "q", provider: "nope-prov", model: "m" })
    expect(unknown.code).toBe("video_provider_unknown")
    expect(String(unknown.error)).toContain("gemini")
    const badFormat = await service.analyze({ video_url: "/tmp/clip.xyz", question: "q", provider: "openrouter", model: "m" })
    expect(badFormat.code).toBe("video_format_unsupported")
    expect((await service.analyze({ question: "q" })).code).toBe("video_url_required")
    expect((await service.analyze({ video_url: "https://cdn.example/clip.mp4" })).code).toBe("video_question_required")
    expect(calls).toHaveLength(0)
    expectNoSentinel(noModel)
  })

  test("#given native provider errors #when billing or transport fails #then classified, scrubbed, and no sampled fallback", async () => {
    let samplerCalls = 0
    const billing = countingFetcher((call) =>
      call.method === "GET"
        ? { status: 200, bytes: videoBytes() }
        : { status: 402, json: { error: { message: `payment required ${SENTINEL}` } } },
    )
    const billingService = createHermesVideoAnalyzeService({
      fetcher: billing.fetcher as HermesVideoHttpFetcher,
      resolveSecret: resolveAll,
      frameSampler: async () => {
        samplerCalls += 1
        return []
      },
      visionService: async () => ({ success: true, analysis: "never" }),
    })
    const billingResult = await billingService.analyze({ video_url: "https://cdn.example/clip.mp4", question: "q", provider: "openrouter", model: "vid-1" })
    expect(billingResult.code).toBe("video_provider_billing_refused")
    expect(String(billingResult.error)).toContain("[redacted]")
    expectNoSentinel(billingResult)
    expect(samplerCalls).toBe(0)

    const throwing: HermesVideoHttpFetcher = async (req) => {
      if (req.method === "GET") return { status: 200, bytes: videoBytes() }
      throw new Error(`dial failed with ${SENTINEL}`)
    }
    const transportService = createHermesVideoAnalyzeService({ fetcher: throwing, resolveSecret: resolveAll })
    const transportResult = await transportService.analyze({ video_url: "https://cdn.example/clip.mp4", question: "q", provider: "openrouter", model: "vid-1" })
    expect(transportResult.code).toBe("video_provider_transport_error")
    expect(String(transportResult.error)).toContain("[redacted]")
    expectNoSentinel(transportResult)
  })
})

// ---------------------------------------------------------------------------
// Video: sampled-frames lane
// ---------------------------------------------------------------------------

describe("hermes-video-analyze sampled lane", () => {
  test("#given a non-native provider #when sampled #then sampler timestamps, per-frame vision calls, and deduped transcript land", async () => {
    const samplerInputs: Array<{ input: HermesVideoSampleInput; timestamps: readonly number[] }> = []
    const visionQuestions: string[] = []
    const service = createHermesVideoAnalyzeService({
      frameSampler: async (input, timestamps) => {
        samplerInputs.push({ input, timestamps })
        return [
          { timestampSeconds: 0, imageUrl: "data:image/png;base64,QQ==" },
          { timestampSeconds: 5, imageUrl: "data:image/png;base64,Qg==" },
          { timestampSeconds: 10, imageUrl: "data:image/png;base64,Qw==" },
        ]
      },
      visionService: async (args) => {
        visionQuestions.push(String(args["question"]))
        const url = String(args["image_url"])
        if (url.endsWith("QQ==")) return { success: true, analysis: "dog runs" }
        if (url.endsWith("Qg==")) return { success: true, analysis: "dog runs" }
        return { success: true, analysis: "cat sleeps" }
      },
    })
    const result = await service.analyze({
      video_url: "/tmp/clip.mp4",
      question: "what happens?",
      provider: "openai-codex",
      duration_seconds: 10,
    })
    expect(result.success).toBe(true)
    expect(result.mode).toBe("sampled-frames")
    expect(result.frame_count).toBe(3)
    expect(samplerInputs).toHaveLength(1)
    expect(samplerInputs[0]?.input).toEqual({ kind: "path", source: "/tmp/clip.mp4", mimeType: "video/mp4" })
    expect(samplerInputs[0]?.timestamps).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9])
    expect(visionQuestions).toHaveLength(3)
    expect(visionQuestions[0]).toContain("sampled at 0 seconds")
    expect(visionQuestions[0]).toContain("what happens?")
    expect(result.transcript).toHaveLength(2)
    expect(result.transcript?.[0]).toEqual({ timestampSeconds: 0, timestamp_seconds: 0, timestamp: "0:00", analysis: "dog runs", repeats: 2 })
    expect(result.transcript?.[1]?.["timestamp"]).toBe("0:10")
    expect(result.transcript?.[1]?.["analysis"]).toBe("cat sleeps")
    expect(result.analysis).toBe("[0:00] dog runs\n[0:10] cat sleeps")
    expect(String(result.scale_note)).toContain("3 frames")
    expect(String(result.scale_note)).toContain("2 distinct")
    expectNoSentinel(result)
  })

  test("#given sampler frames without timestamps #when explicit timestamps are requested #then requested stamps fill by index", async () => {
    const service = createHermesVideoAnalyzeService({
      frameSampler: async () => [
        { imageUrl: "data:image/png;base64,QQ==" },
        { bytesBase64: "Qg==", mimeType: "image/png" },
      ],
      visionService: async (args) => ({ success: true, analysis: String(args["image_url"]).endsWith("QQ==") ? "first" : "second" }),
    })
    const result = await service.analyze({ video_url: "/tmp/clip.mp4", question: "q", provider: "anthropic", timestamps: [3, 7] })
    expect(result.success).toBe(true)
    expect(result.transcript?.map((e) => e.timestampSeconds)).toEqual([3, 7])
    expect(result.analysis).toBe("[0:03] first\n[0:07] second")
  })

  test("#given missing sampler or vision dep #when sampled analysis runs #then exact dep-name refusals before any sampling", async () => {
    const bare = createHermesVideoAnalyzeService({})
    const noSampler = await bare.analyze({ video_url: "/tmp/clip.mp4", question: "q", provider: "anthropic" })
    expect(noSampler.code).toBe("hermes_video_frame_sampler_missing")
    expect(noSampler.missingDep).toBe("hermes-video-frame-sampler")

    let samplerCalls = 0
    const noVision = createHermesVideoAnalyzeService({
      frameSampler: async () => {
        samplerCalls += 1
        return [{ timestampSeconds: 0, imageUrl: "data:image/png;base64,QQ==" }]
      },
    })
    const visionResult = await noVision.analyze({ video_url: "/tmp/clip.mp4", question: "q", provider: "anthropic" })
    expect(visionResult.code).toBe("hermes_video_vision_service_missing")
    expect(visionResult.missingDep).toBe("hermes-vision-service")
    expect(samplerCalls).toBe(0)
    expectNoSentinel(noSampler)
    expectNoSentinel(visionResult)
  })

  test("#given sampler empty, throwing, SSRF-blocked, or all frames failing #when sampled #then structured refusals; partial failure still answers", async () => {
    const empty = createHermesVideoAnalyzeService({
      frameSampler: async () => [],
      visionService: async () => ({ success: true, analysis: "never" }),
    })
    expect((await empty.analyze({ video_url: "/tmp/clip.mp4", question: "q", provider: "anthropic" })).code).toBe("video_frame_sampling_empty")

    const throwingSampler = createHermesVideoAnalyzeService({
      frameSampler: async () => {
        throw new Error("ffmpeg boom")
      },
      visionService: async () => ({ success: true, analysis: "never" }),
    })
    const thrown = await throwingSampler.analyze({ video_url: "/tmp/clip.mp4", question: "q", provider: "anthropic" })
    expect(thrown.code).toBe("video_frame_sampling_failed")
    expect(String(thrown.error)).toContain("ffmpeg boom")

    let ssrfSamplerCalls = 0
    const ssrf = createHermesVideoAnalyzeService({
      frameSampler: async () => {
        ssrfSamplerCalls += 1
        return [{ timestampSeconds: 0, imageUrl: "data:image/png;base64,QQ==" }]
      },
      visionService: async () => ({ success: true, analysis: "never" }),
    })
    const ssrfResult = await ssrf.analyze({ video_url: "https://192.168.0.9/clip.mp4", question: "q", provider: "anthropic" })
    expect(ssrfResult.code).toBe("extract_private_refused")
    expect(ssrfSamplerCalls).toBe(0)

    const allFail = createHermesVideoAnalyzeService({
      frameSampler: async () => [
        { timestampSeconds: 0, imageUrl: "data:image/png;base64,QQ==" },
        { timestampSeconds: 1, imageUrl: "data:image/png;base64,Qg==" },
      ],
      visionService: async () => ({ success: false, code: "vision_provider_http_error", error: "boom" }),
    })
    const allFailResult = await allFail.analyze({ video_url: "/tmp/clip.mp4", question: "q", provider: "anthropic" })
    expect(allFailResult.code).toBe("video_frame_analysis_failed")
    expect(allFailResult.frame_count).toBe(2)
    expect(allFailResult.frame_errors).toHaveLength(2)

    const partial = createHermesVideoAnalyzeService({
      frameSampler: async () => [
        { timestampSeconds: 0, imageUrl: "data:image/png;base64,QQ==" },
        { timestampSeconds: 1, imageUrl: "data:image/png;base64,Qg==" },
      ],
      visionService: async (args) =>
        String(args["image_url"]).endsWith("QQ==")
          ? { success: true, analysis: "only frame" }
          : { success: false, code: "vision_provider_bad_response", error: "empty frame" },
    })
    const partialResult = await partial.analyze({ video_url: "/tmp/clip.mp4", question: "q", provider: "anthropic" })
    expect(partialResult.success).toBe(true)
    expect(partialResult.analysis).toBe("[0:00] only frame")
    expect(partialResult.frame_errors).toHaveLength(1)
    expect(partialResult.frame_errors?.[0]?.["code"]).toBe("vision_provider_bad_response")
  })

  test("#given a native unsupported rejection #when the provider rejects raw video #then sampled fallback runs; without a sampler the fallback refuses by dep name", async () => {
    const rejecting = countingFetcher((call) =>
      call.method === "GET"
        ? { status: 200, bytes: videoBytes() }
        : { status: 400, json: { error: { message: "Codex Responses does not support video_url input" } } },
    )
    const withSampler = createHermesVideoAnalyzeService({
      fetcher: rejecting.fetcher as HermesVideoHttpFetcher,
      resolveSecret: resolveAll,
      frameSampler: async () => [{ timestampSeconds: 0, imageUrl: "data:image/png;base64,QQ==" }],
      visionService: async () => ({ success: true, analysis: "fallback frame scene" }),
    })
    const fallback = await withSampler.analyze({ video_url: "https://cdn.example/clip.mp4", question: "q", provider: "openrouter", model: "vid-1" })
    expect(fallback.success).toBe(true)
    expect(fallback.mode).toBe("sampled-frames")
    expect(fallback.analysis).toBe("[0:00] fallback frame scene")
    expect(rejecting.calls).toHaveLength(2)

    const noSampler = createHermesVideoAnalyzeService({
      fetcher: rejecting.fetcher as HermesVideoHttpFetcher,
      resolveSecret: resolveAll,
      visionService: async () => ({ success: true, analysis: "never" }),
    })
    const refused = await noSampler.analyze({ video_url: "https://cdn.example/clip.mp4", question: "q", provider: "openrouter", model: "vid-1" })
    expect(refused.code).toBe("video_provider_video_unsupported")
    expect(refused.missingDep).toBe("hermes-video-frame-sampler")
    expect(refused.provider).toBe("openrouter")
  })

  test("#given auto video routing #when nous resolves, nobody resolves, or no resolver exists #then native nous or sampled lane answers", async () => {
    const { resolveSecret, refs } = resolverFor({ "env:NOUS_API_KEY": SENTINEL })
    const native = countingFetcher(() => ({ status: 200, json: chatJson("auto nous video") }))
    const nativeService = createHermesVideoAnalyzeService({
      fetcher: native.fetcher as HermesVideoHttpFetcher,
      resolveSecret,
      loadVideo: async () => ({ bytes: videoBytes(), mimeType: "video/mp4" }),
    })
    const nativeResult = await nativeService.analyze({ video_url: "/tmp/clip.mp4", question: "q", model: "vid-auto" })
    expect(nativeResult.success).toBe(true)
    expect(nativeResult.provider).toBe("nous")
    expect(nativeResult.mode).toBe("native-video")
    expect(refs[0]).toBe("env:OPENROUTER_API_KEY")
    expect(native.calls[0]?.url).toBe("https://inference-api.nousresearch.com/v1/chat/completions")

    const sampledDeps = {
      frameSampler: async () => [{ timestampSeconds: 0, imageUrl: "data:image/png;base64,QQ==" }],
      visionService: async () => ({ success: true, analysis: "auto sampled" }),
    }
    const noneService = createHermesVideoAnalyzeService({ resolveSecret: resolveNone, ...sampledDeps })
    const noneResult = await noneService.analyze({ video_url: "/tmp/clip.mp4", question: "q" })
    expect(noneResult.success).toBe(true)
    expect(noneResult.mode).toBe("sampled-frames")

    const bareService = createHermesVideoAnalyzeService({ ...sampledDeps })
    const bareResult = await bareService.analyze({ video_url: "/tmp/clip.mp4", question: "q" })
    expect(bareResult.success).toBe(true)
    expect(bareResult.mode).toBe("sampled-frames")

    const deadEnd = createHermesVideoAnalyzeService({})
    const deadResult = await deadEnd.analyze({ video_url: "/tmp/clip.mp4", question: "q" })
    expect(deadResult.code).toBe("hermes_video_frame_sampler_missing")
  })

  test("#given the real vision service as the frame dep #when sampled frames analyze #then anthropic posts per frame and duplicates merge", async () => {
    const visionFetch = countingFetcher((_call, n) => ({ status: 200, json: anthropicJson(n === 1 ? "same scene" : "same scene") }))
    const visionService = createHermesVisionAnalyzeService({ fetcher: visionFetch.fetcher, resolveSecret: resolveAll })
    const videoService = createHermesVideoAnalyzeService({
      frameSampler: async () => [
        { timestampSeconds: 0, imageUrl: dataUrl(pngBytes(), "image/png") },
        { timestampSeconds: 4, imageUrl: dataUrl(pngBytes(), "image/png") },
      ],
      visionService,
    })
    const result = await videoService.analyze({ video_url: "/tmp/clip.mp4", question: "q", provider: "anthropic", timestamps: [0, 4] })
    expect(result.success).toBe(true)
    expect(result.mode).toBe("sampled-frames")
    expect(result.frame_count).toBe(2)
    expect(result.transcript).toHaveLength(1)
    expect(result.transcript?.[0]?.["repeats"]).toBe(2)
    expect(result.analysis).toBe("[0:00] same scene")
    expect(visionFetch.calls).toHaveLength(2)
    expect(visionFetch.calls[0]?.url).toBe("https://api.anthropic.com/v1/messages")
    expect(visionFetch.calls[0]?.headers["x-api-key"]).toBe(SENTINEL)
    expectNoSentinel(result)
  })
})

// ---------------------------------------------------------------------------
// Feature registration + W5 shell end-to-end
// ---------------------------------------------------------------------------

describe("hermes vision/video feature registration and W5 shells", () => {
  let dir = ""
  afterEach(() => {
    if (dir !== "") rmSync(dir, { recursive: true, force: true })
  })

  test("#given both microlith features #when initialized #then services land under the W5 keys and claim zero tools", async () => {
    dir = freshDir("omo-vision-video-")
    const services = new Map<string, unknown>()
    const visionFeature = createHermesVisionAnalyzeFeature({})
    const videoFeature = createHermesVideoAnalyzeFeature({})
    expect(visionFeature.name).toBe("hermes-vision-analyze")
    expect(videoFeature.name).toBe("hermes-video-analyze")
    expect(visionFeature.claims?.tools ?? []).toEqual([])
    expect(videoFeature.claims?.tools ?? []).toEqual([])
    await initFeature(visionFeature, dir, services)
    await initFeature(videoFeature, dir, services)
    const visionService = services.get("hermes-vision-service") as { analyze: unknown; execute: unknown }
    const videoService = services.get("hermes-video-service") as { analyze: unknown; execute: unknown }
    expect(typeof visionService.analyze).toBe("function")
    expect(typeof visionService.execute).toBe("function")
    expect(typeof videoService.analyze).toBe("function")
    expect(typeof videoService.execute).toBe("function")
  })

  test("#given W5 web-media tools with the services in the fake map #when vision_analyze and video_analyze execute #then real engine answers; without services the shell still refuses by name", async () => {
    dir = freshDir("omo-vision-video-w5-")
    const services = new Map<string, unknown>()
    const visionFetch = countingFetcher(() => ({ status: 200, json: chatJson("shell vision answer") }))
    await initFeature(
      createHermesVisionAnalyzeFeature({ fetcher: visionFetch.fetcher, resolveSecret: resolveAll }),
      dir,
      services,
    )
    const videoFetch = countingFetcher((call) =>
      call.method === "GET" ? { status: 200, bytes: videoBytes() } : { status: 200, json: chatJson("shell video answer") },
    )
    await initFeature(
      createHermesVideoAnalyzeFeature({ fetcher: videoFetch.fetcher as HermesVideoHttpFetcher, resolveSecret: resolveAll }),
      dir,
      services,
    )
    const { tools } = await initFeature(createHermesToolsWebMediaFeature(), dir, services)
    const toolCtx = { sessionID: "vision-video-session", ask: async () => ({ q0: "answer" }), abort: () => undefined }

    const visionResult = await tools["vision_analyze"]!.execute(
      { image_url: dataUrl(pngBytes(), "image/png"), question: "shell q", provider: "openrouter", model: "shell-vision" },
      toolCtx,
    )
    expect(isRecord(visionResult)).toBe(true)
    if (isRecord(visionResult)) {
      expect(visionResult["success"]).toBe(true)
      expect(visionResult["analysis"]).toBe("shell vision answer")
    }
    expectNoSentinel(visionResult)
    expect(visionFetch.calls[0]?.url).toBe("https://openrouter.ai/api/v1/chat/completions")

    const videoResult = await tools["video_analyze"]!.execute(
      { video_url: "https://cdn.example/clip.mp4", question: "shell q", provider: "openrouter", model: "shell-video" },
      toolCtx,
    )
    expect(isRecord(videoResult)).toBe(true)
    if (isRecord(videoResult)) {
      expect(videoResult["success"]).toBe(true)
      expect(videoResult["analysis"]).toBe("shell video answer")
      expect(videoResult["mode"]).toBe("native-video")
    }
    expectNoSentinel(videoResult)
    expect(videoFetch.calls).toHaveLength(2)

    // Bare shell (no services in a fresh map) keeps the exact W5 refusal.
    const bareServices = new Map<string, unknown>()
    const bare = await initFeature(createHermesToolsWebMediaFeature(), dir, bareServices)
    const refusedVision = await bare.tools["vision_analyze"]!.execute({ image_url: "u", question: "q" }, toolCtx)
    expect(codeOf(refusedVision)).toBe("hermes_vision_analyze_service_missing")
    const refusedVideo = await bare.tools["video_analyze"]!.execute({ video_url: "u", question: "q" }, toolCtx)
    expect(codeOf(refusedVideo)).toBe("hermes_video_analyze_service_missing")
  })

  test("#given every collected result in this file #when swept #then the sentinel secret appears nowhere", () => {
    expect(collected.length).toBeGreaterThan(10)
    expect(collected.join("\n").includes(SENTINEL)).toBe(false)
  })
})
