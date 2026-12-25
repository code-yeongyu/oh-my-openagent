// Hermes-parity reimplementation (Nous Research Hermes Agent, MIT).
// Source behavior: `hermes-agent` tools/web_tools.py (WEB_SEARCH_SCHEMA,
// WEB_EXTRACT_SCHEMA), plugins/web/xai/x_search.py (x_search),
// tools/vision_tools.py (VISION_ANALYZE_SCHEMA, VIDEO_ANALYZE_SCHEMA),
// tools/image_generation_tool.py (IMAGE_GENERATE_SCHEMA),
// tools/video_generation_tool.py (VIDEO_GENERATE_SCHEMA),
// plugins/video_gen/xai/__init__.py (XAI_VIDEO_EDIT_SCHEMA,
// XAI_VIDEO_EXTEND_SCHEMA), tools/tts_tool.py (TTS_SCHEMA).
// W5 rows H040-H108 (T01, T02, T09-T15, T63). Tool SHELLS only: handlers
// dispatch to injected service deps and refuse by exact dep name when the
// dep is absent. No network in this file; engines are W9/S7 surfaces.
//
// Service deps (factory field -> ctx.services key -> refusal code):
//   webSearch        -> "hermes-web-search-service"        -> hermes_web_search_service_missing
//   webExtract       -> "hermes-web-extract-service"       -> hermes_web_extract_service_missing
//   xSearch          -> "hermes-x-search-service"          -> hermes_x_search_service_missing
//   visionAnalyze    -> "hermes-vision-service"            -> hermes_vision_analyze_service_missing
//   videoAnalyze     -> "hermes-video-service"             -> hermes_video_analyze_service_missing
//   imageGenerate    -> "hermes-image-generate-service"    -> hermes_image_generate_service_missing
//   videoGenerate    -> "hermes-video-generate-service"    -> hermes_video_generate_service_missing
//   xaiVideo         -> "hermes-xai-video-service"         -> hermes_xai_video_edit_service_missing / hermes_xai_video_extend_service_missing
//   textToSpeech     -> "hermes-tts-service"               -> hermes_text_to_speech_service_missing
// A service dep is a function (args) => Promise<unknown> or an object with a
// matching method (search/extract/analyze/generate/edit/extend/speak/execute).

import type { V1ToolDefinition } from "../kernel/host-types.ts"
import { defineFeature, type FeatureContext, type MicroFeature } from "../kernel/micro-feature.ts"
import type { HermesDispatchHandler } from "./hermes-dispatch.ts"

export const HERMES_WEB_MEDIA_TOOL_NAMES = [
  "web_search",
  "web_extract",
  "x_search",
  "vision_analyze",
  "video_analyze",
  "image_generate",
  "video_generate",
  "xai_video_edit",
  "xai_video_extend",
  "text_to_speech",
] as const

export interface HermesToolSchemaDef {
  name: string
  description: string
  parameters: Record<string, unknown>
}

export const HERMES_WEB_MEDIA_SCHEMAS: Record<string, HermesToolSchemaDef> = {
  web_search: {
    name: "web_search",
    description: "Search the web; titles/URLs/snippets from the configured backend. Operators (site:, filetype:, quotes, -term) pass through to the backend verbatim.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string" },
        limit: { type: "integer" },
      },
      required: ["query"],
    },
  },
  web_extract: {
    name: "web_extract",
    description: "Extract clean markdown/text from URLs, including PDFs. No LLM summarization; pages within the char budget return whole.",
    parameters: {
      type: "object",
      properties: {
        urls: { type: "array", items: { type: "string" } },
        char_limit: { type: "integer" },
      },
      required: ["urls"],
    },
  },
  x_search: {
    name: "x_search",
    description: "Read-only X (Twitter) post/profile/thread discovery via xAI server-side search. Not an account-actions tool. Requires xAI credentials at the engine (W9).",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string" },
        allowed_x_handles: { type: "array", items: { type: "string" } },
        excluded_x_handles: { type: "array", items: { type: "string" } },
        from_date: { type: "string" },
        to_date: { type: "string" },
        enable_image_understanding: { type: "boolean" },
        enable_video_understanding: { type: "boolean" },
      },
      required: ["query"],
    },
  },
  vision_analyze: {
    name: "vision_analyze",
    description: "Load an image into the conversation and answer about it with a vision model. Optional region crop coordinates pass through to the engine.",
    parameters: {
      type: "object",
      properties: {
        image_url: { type: "string" },
        question: { type: "string" },
        region: { type: "object" },
      },
      required: ["image_url", "question"],
    },
  },
  video_analyze: {
    name: "video_analyze",
    description: "Analyze a video file/URL with a video-capable model (video toolset, opt-in at the engine).",
    parameters: {
      type: "object",
      properties: {
        video_url: { type: "string" },
        question: { type: "string" },
      },
      required: ["video_url", "question"],
    },
  },
  image_generate: {
    name: "image_generate",
    description: "Generate or edit an image with the configured provider model. Provider capability (aspect ratios, edit/reference inputs) is rendered at serving time by the engine.",
    parameters: {
      type: "object",
      properties: {
        prompt: { type: "string" },
        aspect_ratio: { type: "string" },
      },
      required: ["prompt"],
    },
  },
  video_generate: {
    name: "video_generate",
    description: "Text-to-video, image-to-video, or reference-to-video via the configured provider. The engine tightens enums to provider caps; an operation field is never accepted.",
    parameters: {
      type: "object",
      properties: {
        prompt: { type: "string" },
        duration: { type: "number" },
        aspect_ratio: { type: "string" },
        resolution: { type: "string" },
      },
      required: ["prompt"],
    },
  },
  xai_video_edit: {
    name: "xai_video_edit",
    description: "Edit an existing public MP4 with xAI. video_url must be a public http/https URL; the engine refuses unconfigured providers with a structured provider_not_configured error.",
    parameters: {
      type: "object",
      properties: {
        prompt: { type: "string" },
        video_url: { type: "string" },
      },
      required: ["prompt", "video_url"],
    },
  },
  xai_video_extend: {
    name: "xai_video_extend",
    description: "Extend an existing MP4 with xAI. video_url must be a public http/https URL; duration is clamped by the provider.",
    parameters: {
      type: "object",
      properties: {
        prompt: { type: "string" },
        video_url: { type: "string" },
        duration: { type: "number" },
      },
      required: ["prompt", "video_url"],
    },
  },
  text_to_speech: {
    name: "text_to_speech",
    description: "Convert text to a MEDIA: audio path the platform delivers natively. Provider per-request caps split into ordered chunks, never silently truncated. Voice/provider are user-configured, not model-selected.",
    parameters: {
      type: "object",
      properties: {
        text: { type: "string" },
        output_path: { type: "string" },
        speed: { type: "number", minimum: 0.25, maximum: 4.0 },
        instructions: { type: "string" },
      },
      required: ["text"],
    },
  },
}

export type HermesWebMediaService =
  | ((args: Record<string, unknown>) => Promise<unknown>)
  | Record<string, unknown>

export interface HermesWebMediaDeps {
  webSearch?: HermesWebMediaService
  webExtract?: HermesWebMediaService
  xSearch?: HermesWebMediaService
  visionAnalyze?: HermesWebMediaService
  videoAnalyze?: HermesWebMediaService
  imageGenerate?: HermesWebMediaService
  videoGenerate?: HermesWebMediaService
  xaiVideo?: HermesWebMediaService
  textToSpeech?: HermesWebMediaService
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function servicesFrom(callCtx: Record<string, unknown>): Map<string, unknown> | undefined {
  const candidate = callCtx["services"]
  return candidate instanceof Map ? candidate : undefined
}

async function invokeService(
  service: unknown,
  args: Record<string, unknown>,
  methods: readonly string[],
): Promise<unknown> {
  if (typeof service === "function") {
    return await (service as (a: Record<string, unknown>) => Promise<unknown>)(args)
  }
  if (isRecord(service)) {
    for (const method of methods) {
      const fn = service[method]
      if (typeof fn === "function") {
        return await (fn as (a: Record<string, unknown>) => Promise<unknown>).call(service, args)
      }
    }
  }
  throw new Error("service dep is present but not callable (no function or known method)")
}

function makeHandler(spec: {
  tool: string
  factoryDep: HermesWebMediaService | undefined
  serviceKey: string
  refusalCode: string
  methods: readonly string[]
}): HermesDispatchHandler {
  return async (args, callCtx) => {
    const services = servicesFrom(callCtx)
    const dep = spec.factoryDep ?? services?.get(spec.serviceKey)
    if (dep === undefined) {
      return {
        ok: false,
        code: spec.refusalCode,
        error: `${spec.refusalCode}: tool '${spec.tool}' requires the injected service '${spec.serviceKey}'; none was provided, so the call is refused instead of inventing output`,
        tool: spec.tool,
        missingDep: spec.serviceKey,
      }
    }
    const result = await invokeService(dep, args, spec.methods)
    return result
  }
}

export function createHermesWebMediaHandlers(deps: HermesWebMediaDeps = {}): Record<string, HermesDispatchHandler> {
  const specs: Array<Parameters<typeof makeHandler>[0]> = [
    { tool: "web_search", factoryDep: deps.webSearch, serviceKey: "hermes-web-search-service", refusalCode: "hermes_web_search_service_missing", methods: ["search", "execute"] },
    { tool: "web_extract", factoryDep: deps.webExtract, serviceKey: "hermes-web-extract-service", refusalCode: "hermes_web_extract_service_missing", methods: ["extract", "execute"] },
    { tool: "x_search", factoryDep: deps.xSearch, serviceKey: "hermes-x-search-service", refusalCode: "hermes_x_search_service_missing", methods: ["search", "execute"] },
    { tool: "vision_analyze", factoryDep: deps.visionAnalyze, serviceKey: "hermes-vision-service", refusalCode: "hermes_vision_analyze_service_missing", methods: ["analyze", "execute"] },
    { tool: "video_analyze", factoryDep: deps.videoAnalyze, serviceKey: "hermes-video-service", refusalCode: "hermes_video_analyze_service_missing", methods: ["analyze", "execute"] },
    { tool: "image_generate", factoryDep: deps.imageGenerate, serviceKey: "hermes-image-generate-service", refusalCode: "hermes_image_generate_service_missing", methods: ["generate", "execute"] },
    { tool: "video_generate", factoryDep: deps.videoGenerate, serviceKey: "hermes-video-generate-service", refusalCode: "hermes_video_generate_service_missing", methods: ["generate", "execute"] },
    { tool: "xai_video_edit", factoryDep: deps.xaiVideo, serviceKey: "hermes-xai-video-service", refusalCode: "hermes_xai_video_edit_service_missing", methods: ["edit", "execute"] },
    { tool: "xai_video_extend", factoryDep: deps.xaiVideo, serviceKey: "hermes-xai-video-service", refusalCode: "hermes_xai_video_extend_service_missing", methods: ["extend", "execute"] },
    { tool: "text_to_speech", factoryDep: deps.textToSpeech, serviceKey: "hermes-tts-service", refusalCode: "hermes_text_to_speech_service_missing", methods: ["speak", "execute"] },
  ]
  const handlers: Record<string, HermesDispatchHandler> = {}
  for (const spec of specs) handlers[spec.tool] = makeHandler(spec)
  return handlers
}

export function parseHermesToolsWebMediaConfig(input: unknown): Record<string, unknown> {
  if (input !== null && typeof input === "object" && !Array.isArray(input)) {
    return input as Record<string, unknown>
  }
  return {}
}

export function createHermesToolsWebMediaFeature(deps: HermesWebMediaDeps = {}): MicroFeature<Record<string, unknown>> {
  return defineFeature<Record<string, unknown>>({
    name: "hermes-tools-web-media",
    apiVersion: 1,
    provides: ["hermes-tools-web-media"],
    configSchema: { parse: parseHermesToolsWebMediaConfig },
    claims: { tools: [...HERMES_WEB_MEDIA_TOOL_NAMES] },
    init(ctx: FeatureContext<Record<string, unknown>>) {
      const handlers = createHermesWebMediaHandlers(deps)
      const tools: Record<string, V1ToolDefinition> = {}
      for (const name of HERMES_WEB_MEDIA_TOOL_NAMES) {
        const schema = HERMES_WEB_MEDIA_SCHEMAS[name]!
        const handler = handlers[name]!
        tools[name] = {
          description: schema.description,
          args: schema.parameters,
          execute: async (args: Record<string, unknown>, toolCtx: { sessionID: string }) =>
            handler(args, { sessionID: toolCtx.sessionID, tool: name, services: ctx.services }),
        }
      }
      ctx.services.set("hermes-tools-web-media", { handlers, schemas: HERMES_WEB_MEDIA_SCHEMAS })
      return { tools }
    },
  })
}
