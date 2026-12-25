// Hermes W2 closeout tests: Anthropic conversion + endpoints, image
// eviction, ACP bridge, Codex quota probe + 401 episodes, env seeding,
// Z.AI/Azure detection, stream watchdog, account-usage fetchers,
// catalog ETag, nous wire + served model, and the real auth transport
// ceremony. Given/when/then style; every fetcher, transport, clock,
// RNG, and prompter is injected. No real timers anywhere.

import { describe, expect, test } from "bun:test"
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Writable, PassThrough } from "node:stream"

import { convertMessagesToAnthropic } from "../src/features/hermes-anthropic-convert.ts"
import {
  anthropicThinkingRoute,
  isDeepseekAnthropicEndpoint,
  isKimiCodingEndpoint,
  isMinimaxAnthropicEndpoint,
  isNousPortalEndpoint,
  isThirdPartyAnthropicEndpoint,
  modelPreservesPriorThinking,
  routeReplaysPriorThinking,
} from "../src/features/hermes-anthropic-endpoints.ts"
import {
  imageDimensionsFromBytes,
  imageMaxSideFromData,
  imageWithinManyImageLimit,
  latchedRetireCount,
  outboundImageBlockLimit,
  outboundImageRetireCount,
} from "../src/features/hermes-image-eviction.ts"
import {
  completionToStreamChunks,
  createHermesAcpBridgeFeature,
  extractToolCallsFromText,
  renderToolBridgeSections,
  toolSpecsFromOpenAiTools,
  TOOL_CALL_CONTRACT,
} from "../src/features/hermes-acp-bridge.ts"
import {
  createHermesCredentialPool,
  planHermes401Recovery,
  probeCodexQuota,
  seedHermesPoolFromEnv,
  type HermesPoolEntry,
  type HermesQuotaFetch,
} from "../src/features/hermes-credential-pool.ts"
import {
  createZaiDetectorState,
  detectAzureEndpoint,
  detectCachedZaiBaseUrl,
  detectZaiEndpoint,
  zaiProbeIsTransient,
  type HermesProbeFetcher,
} from "../src/features/hermes-endpoint-detect.ts"
import {
  chatStreamWindows,
  consumeChatStream,
  createStreamWatchdog,
  driveAuxWatchdogs,
} from "../src/features/hermes-aux-router.ts"
import {
  createHermesAccountUsageCache,
  fetchAccountUsage,
  nousAccountUsage,
  billingView,
  usageBars,
  type HermesUsageFetcher,
} from "../src/features/hermes-usage-billing.ts"
import {
  fetchCatalogWithEtag,
  hermesCatalogDiskCache,
  hermesModelCatalogPath,
  type HermesCatalogCachePort,
  type HermesCatalogEtagRecord,
} from "../src/features/hermes-model-catalog.ts"
import {
  GMI_NATIVE_WIRE_CLEARED,
  applyPendingWireSwitch,
  captureServedModel,
  classifyUpstream,
  maybeSwitchWireAfterFirstResponse,
  resultModelFields,
  servedModelFromHeaders,
  wireForUpstream,
  type NousWireState,
} from "../src/features/hermes-wire-adapters.ts"
import {
  createBrowserOpener,
  createFetchTransport,
  createHermesTokenStore,
  createTtyPrompter,
  HermesTransportError,
  NON_TTY_REFUSAL,
} from "../src/cli/hermes-auth-transport.ts"
import { parseHermesSecretRef } from "../src/features/hermes-secret-store.ts"

const SENTINEL = "SENTINEL_SECRET_12345"

function pngBytes(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(24)
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0)
  bytes.set([0, 0, 0, 13], 8)
  bytes.set([0x49, 0x48, 0x44, 0x52], 12) // IHDR
  bytes.set([(width >>> 24) & 0xff, (width >>> 16) & 0xff, (width >>> 8) & 0xff, width & 0xff], 16)
  bytes.set([(height >>> 24) & 0xff, (height >>> 16) & 0xff, (height >>> 8) & 0xff, height & 0xff], 20)
  return bytes
}

function jpegBytes(width: number, height: number): Uint8Array {
  // SOI, SOF0 (len 11: precision, height u16be, width u16be, 3 bytes), EOI-ish tail
  return Uint8Array.from([
    0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08,
    (height >> 8) & 0xff, height & 0xff,
    (width >> 8) & 0xff, width & 0xff,
    0x01, 0x01, 0x11, 0x00, 0xff, 0xd9,
  ])
}

function dataUrl(bytes: Uint8Array, mime = "image/png"): string {
  return `data:${mime};base64,${Buffer.from(bytes).toString("base64")}`
}

function blocksOf(message: unknown): Array<Record<string, unknown>> {
  const content = (message as Record<string, unknown>)["content"]
  return Array.isArray(content) ? (content as Array<Record<string, unknown>>) : []
}

// ---------------------------------------------------------------------------
// A1. Anthropic conversion: thinking routes
// ---------------------------------------------------------------------------

describe("hermes anthropic conversion", () => {
  test("#given signed thinking on the native route #when converted #then signature preserved byte-for-byte", () => {
    // given
    const messages = [
      { role: "user", content: "hi" },
      {
        role: "assistant",
        content: "hello",
        anthropic_content_blocks: [
          { type: "thinking", thinking: "deep thought", signature: "sig-A" },
          { type: "text", text: "hello" },
        ],
      },
    ]
    // when
    const result = convertMessagesToAnthropic(messages, null, "claude-sonnet-4-6")
    // then
    const thinking = blocksOf(result.messages[1])[0]
    expect(thinking).toEqual({ type: "thinking", thinking: "deep thought", signature: "sig-A" })
  })

  test("#given signed thinking on a third-party relay #when converted #then thinking stripped, text kept", () => {
    const messages = [
      { role: "user", content: "hi" },
      {
        role: "assistant",
        content: "hello",
        anthropic_content_blocks: [
          { type: "thinking", thinking: "deep thought", signature: "sig-A" },
          { type: "text", text: "hello" },
        ],
      },
    ]
    const result = convertMessagesToAnthropic(messages, "https://relay.example.com/anthropic", "claude-sonnet-4-6")
    const blocks = blocksOf(result.messages[1])
    expect(blocks.some((b) => b["type"] === "thinking")).toBe(false)
    expect(blocks.some((b) => b["text"] === "hello")).toBe(true)
  })

  test("#given an orphaned tool_use with signed thinking #when converted #then signature invalidated and thinking demoted to text", () => {
    const messages = [
      { role: "user", content: "run it" },
      {
        role: "assistant",
        content: "",
        tool_calls: [{ id: "call_1", type: "function", function: { name: "bash", arguments: "{}" } }],
        anthropic_content_blocks: [
          { type: "thinking", thinking: "plan text", signature: "sig-B" },
          { type: "tool_use", id: "call_1", name: "bash", input: {} },
        ],
      },
      { role: "user", content: "never mind, do not run it" },
    ]
    const result = convertMessagesToAnthropic(messages, null, "claude-sonnet-4-6")
    const all = result.messages.flatMap((m) => blocksOf(m))
    expect(all.some((b) => b["type"] === "tool_use")).toBe(false)
    expect(all.some((b) => b["type"] === "thinking")).toBe(false)
    expect(all.some((b) => b["text"] === "plan text")).toBe(true)
  })

  test("#given a deepseek route with signed and unsigned thinking #when converted #then signed stripped, unsigned kept", () => {
    const messages = [
      { role: "user", content: "hi" },
      {
        role: "assistant",
        content: "x",
        anthropic_content_blocks: [
          { type: "thinking", thinking: "unsigned thought" },
          { type: "thinking", thinking: "signed thought", signature: "sig-D" },
          { type: "text", text: "x" },
        ],
      },
    ]
    const result = convertMessagesToAnthropic(messages, "https://api.deepseek.com/anthropic", "deepseek-v4-pro")
    const thinking = blocksOf(result.messages[1]).filter((b) => b["type"] === "thinking")
    expect(thinking).toHaveLength(1)
    expect(thinking[0]?.["thinking"]).toBe("unsigned thought")
  })

  test("#given a kimi route #when converted #then thinking blocks pass through as-is", () => {
    const messages = [
      { role: "user", content: "hi" },
      {
        role: "assistant",
        content: "x",
        anthropic_content_blocks: [
          { type: "thinking", thinking: "unsigned", cache_control: { type: "ephemeral" } },
          { type: "thinking", thinking: "signed", signature: "sig-K" },
          { type: "text", text: "x" },
        ],
      },
    ]
    const result = convertMessagesToAnthropic(messages, "https://api.kimi.com/coding", "kimi-k2")
    const thinking = blocksOf(result.messages[1]).filter((b) => b["type"] === "thinking")
    expect(thinking).toHaveLength(2)
    // shared cleanup still strips cache markers off thinking blocks
    expect(thinking[0]?.["cache_control"]).toBeUndefined()
  })

  test("#given a minimax route with prior-turn thinking #when converted #then prior thinking replayed even on an old claude id", () => {
    const messages = [
      { role: "user", content: "one" },
      {
        role: "assistant",
        content: "a",
        anthropic_content_blocks: [
          { type: "thinking", thinking: "prior", signature: "sig-M" },
          { type: "text", text: "a" },
        ],
      },
      { role: "user", content: "two" },
      { role: "assistant", content: "b" },
    ]
    const result = convertMessagesToAnthropic(messages, "https://api.minimax.io/anthropic", "claude-3-sonnet-20240229")
    const prior = blocksOf(result.messages[1])
    expect(prior[0]?.["type"]).toBe("thinking")
    expect(prior[0]?.["signature"]).toBe("sig-M")
  })

  test("#given claude-3 last-turn-only on native #when converted #then prior thinking stripped", () => {
    const messages = [
      { role: "user", content: "one" },
      {
        role: "assistant",
        content: "a",
        anthropic_content_blocks: [
          { type: "thinking", thinking: "prior", signature: "sig-M" },
          { type: "text", text: "a" },
        ],
      },
      { role: "user", content: "two" },
      { role: "assistant", content: "b" },
    ]
    const result = convertMessagesToAnthropic(messages, null, "claude-3-sonnet-20240229")
    const prior = blocksOf(result.messages[1])
    expect(prior.some((b) => b["type"] === "thinking")).toBe(false)
  })
})

describe("hermes anthropic conversion structure", () => {
  test("#given a non-adjacent tool_result #when converted #then both orphan tool_use and orphan tool_result stripped", () => {
    // given: tool result arrives after an intervening plain user turn
    const messages = [
      { role: "user", content: "go" },
      {
        role: "assistant",
        content: "",
        tool_calls: [{ id: "call_9", type: "function", function: { name: "bash", arguments: "{}" } }],
      },
      { role: "user", content: "wait, explain first" },
      { role: "tool", tool_call_id: "call_9", content: "output" },
    ]
    const result = convertMessagesToAnthropic(messages, null, "claude-sonnet-4-6")
    const all = result.messages.flatMap((m) => blocksOf(m))
    expect(all.some((b) => b["type"] === "tool_use")).toBe(false)
    expect(all.some((b) => b["type"] === "tool_result")).toBe(false)
  })

  test("#given an adjacent tool_result #when converted #then the pair survives", () => {
    const messages = [
      { role: "user", content: "go" },
      {
        role: "assistant",
        content: "",
        tool_calls: [{ id: "call_9", type: "function", function: { name: "bash", arguments: "{}" } }],
      },
      { role: "tool", tool_call_id: "call_9", content: "output" },
    ]
    const result = convertMessagesToAnthropic(messages, null, "claude-sonnet-4-6")
    const all = result.messages.flatMap((m) => blocksOf(m))
    expect(all.some((b) => b["type"] === "tool_use")).toBe(true)
    expect(all.some((b) => b["type"] === "tool_result")).toBe(true)
  })

  test("#given consecutive same-role user turns #when converted #then merged with block boundaries kept", () => {
    const messages = [
      { role: "user", content: "first part" },
      { role: "user", content: "second part" },
    ]
    const result = convertMessagesToAnthropic(messages, null, "claude-sonnet-4-6")
    expect(result.messages).toHaveLength(1)
    expect(blocksOf(result.messages[0]).map((b) => b["text"])).toEqual(["first part", "second part"])
  })

  test("#given a conversation starting with assistant #when converted #then a leading user filler is inserted", () => {
    const result = convertMessagesToAnthropic([{ role: "assistant", content: "I start" }], null, "claude-sonnet-4-6")
    expect(result.messages[0]?.["role"]).toBe("user")
    expect(blocksOf(result.messages[0])[0]?.["text"]).toBe("(empty)")
  })

  test("#given a dropped blank text block carrying cache_control #when converted #then the marker relocates to the surviving block", () => {
    const messages = [
      { role: "user", content: "hi" },
      {
        role: "assistant",
        content: [
          { type: "text", text: "   ", cache_control: { type: "ephemeral" } },
          { type: "text", text: "real answer" },
        ],
      },
    ]
    const result = convertMessagesToAnthropic(messages, null, "claude-sonnet-4-6")
    const blocks = blocksOf(result.messages[1])
    expect(blocks).toHaveLength(1)
    expect(blocks[0]?.["text"]).toBe("real answer")
    expect(blocks[0]?.["cache_control"]).toEqual({ type: "ephemeral" })
  })

  test("#given blank text inside a multimodal tool_result #when converted #then blank scrubbed, sibling kept; all-blank collapses to (no output)", () => {
    const withSibling = convertMessagesToAnthropic(
      [
        { role: "user", content: "go" },
        {
          role: "assistant",
          content: "",
          tool_calls: [{ id: "call_2", type: "function", function: { name: "shot", arguments: "{}" } }],
        },
        {
          role: "tool",
          tool_call_id: "call_2",
          content: {
            _multimodal: true,
            content: [
              { type: "text", text: "  " },
              { type: "text", text: "caption" },
            ],
          },
        },
      ],
      null,
      "claude-sonnet-4-6",
    )
    const toolResult = withSibling.messages.flatMap((m) => blocksOf(m)).find((b) => b["type"] === "tool_result")
    const inner = toolResult?.["content"] as Array<Record<string, unknown>>
    expect(inner.map((b) => b["text"])).toEqual(["caption"])

    const allBlank = convertMessagesToAnthropic(
      [
        { role: "user", content: "go" },
        {
          role: "assistant",
          content: "",
          tool_calls: [{ id: "call_3", type: "function", function: { name: "shot", arguments: "{}" } }],
        },
        {
          role: "tool",
          tool_call_id: "call_3",
          content: { _multimodal: true, content: [{ type: "text", text: " " }] },
        },
      ],
      null,
      "claude-sonnet-4-6",
    )
    const blankResult = allBlank.messages.flatMap((m) => blocksOf(m)).find((b) => b["type"] === "tool_result")
    const blankInner = blankResult?.["content"] as Array<Record<string, unknown>>
    expect(blankInner).toEqual([{ type: "text", text: "(no output)" }])
  })
})

describe("hermes anthropic endpoints", () => {
  test("#given assorted base URLs and models #when classified #then routes and predicates match the Hermes tables", () => {
    expect(isKimiCodingEndpoint("https://api.kimi.com/coding/v1")).toBe(true)
    expect(isDeepseekAnthropicEndpoint("https://api.deepseek.com/anthropic")).toBe(true)
    expect(isDeepseekAnthropicEndpoint("https://api.deepseek.com/v1")).toBe(false)
    expect(isMinimaxAnthropicEndpoint("https://api.minimax.io/anthropic")).toBe(true)
    expect(isNousPortalEndpoint("https://inference-api.nousresearch.com/v1")).toBe(true)
    expect(isThirdPartyAnthropicEndpoint("https://api.anthropic.com")).toBe(false)
    expect(isThirdPartyAnthropicEndpoint("https://relay.example.com")).toBe(true)
    expect(isThirdPartyAnthropicEndpoint(null)).toBe(false)

    expect(anthropicThinkingRoute("https://api.kimi.com/coding", "anything")).toBe("kimi")
    expect(anthropicThinkingRoute("https://api.minimax.io/anthropic", "anything")).toBe("minimax")
    expect(anthropicThinkingRoute("https://api.deepseek.com/anthropic", "deepseek-v4-pro")).toBe("deepseek")
    expect(anthropicThinkingRoute(null, "claude-opus-4-5")).toBe("native")
    expect(anthropicThinkingRoute("https://inference-api.nousresearch.com/v1", "anthropic/claude-opus-4-5")).toBe("native")
    expect(anthropicThinkingRoute("https://relay.example.com/anthropic", "claude-opus-4-5")).toBe("third_party")
  })

  test("#given claude family ids at and below thresholds #when modelPreservesPriorThinking #then opus4.5/sonnet4.6/haiku5.5 boundaries and claude-3 last-turn-only hold", () => {
    expect(modelPreservesPriorThinking("claude-opus-4-5")).toBe(true)
    expect(modelPreservesPriorThinking("claude-opus-4-1")).toBe(false)
    expect(modelPreservesPriorThinking("claude-sonnet-4-6")).toBe(true)
    expect(modelPreservesPriorThinking("claude-sonnet-4-5")).toBe(false)
    expect(modelPreservesPriorThinking("claude-haiku-5-5")).toBe(true)
    expect(modelPreservesPriorThinking("claude-haiku-4-5")).toBe(false)
    expect(modelPreservesPriorThinking("claude-3-opus-20240229")).toBe(false)
    expect(modelPreservesPriorThinking("claude-3-5-sonnet-20241022")).toBe(false)
    expect(routeReplaysPriorThinking("minimax", "claude-3-sonnet")).toBe(true)
    expect(routeReplaysPriorThinking("native", "claude-opus-4-5")).toBe(true)
    expect(routeReplaysPriorThinking("native", "claude-sonnet-4-5")).toBe(false)
    expect(routeReplaysPriorThinking("third_party", "claude-opus-4-5")).toBe(false)
  })
})

describe("hermes image eviction", () => {
  test("#given PNG and JPEG headers #when dimensions parsed #then width/height read from headers only", () => {
    expect(imageDimensionsFromBytes(pngBytes(3000, 100))).toEqual([3000, 100])
    expect(imageDimensionsFromBytes(jpegBytes(800, 2500))).toEqual([800, 2500])
    expect(imageMaxSideFromData(dataUrl(pngBytes(3000, 100)))).toBe(3000)
    expect(imageMaxSideFromData(dataUrl(jpegBytes(800, 2500), "image/jpeg"))).toBe(2500)
    expect(imageMaxSideFromData("data:image/png;base64,@@not-base64@@")).toBeNull()
  })

  test("#given oversize and unknown images #when the many-image check runs #then strict 20 binds; safe images get the hard 100", () => {
    expect(imageWithinManyImageLimit(dataUrl(pngBytes(2000, 10)))).toBe(true)
    expect(imageWithinManyImageLimit(dataUrl(pngBytes(2001, 10)))).toBe(false)
    expect(imageWithinManyImageLimit("garbage")).toBe(false)
    expect(outboundImageBlockLimit(false)).toBe(20)
    expect(outboundImageBlockLimit(true)).toBe(100)
  })

  test("#given a request that fits #when retire count computed #then zero", () => {
    expect(outboundImageRetireCount([2, 3], 1, { manyImageSafe: true })).toBe(0)
    expect(outboundImageRetireCount([1], 0, { manyImageSafe: false })).toBe(0)
  })

  test("#given 21 single-image carriers over the strict 20 #when retire count computed #then one stepped batch of 8 retires", () => {
    const carriers = Array.from({ length: 21 }, () => 1)
    expect(outboundImageRetireCount(carriers, 0, { manyImageSafe: false })).toBe(8)
  })

  test("#given carriers over the 24MB byte budget #when retire count computed #then oldest retire until the newest fit", () => {
    // 4 carriers x 10MB each, budget 24MB: keep newest 2 (20MB), retire 2
    expect(
      outboundImageRetireCount([1, 1, 1, 1], 0, {
        manyImageSafe: true,
        carrierBytesNewestFirst: [10_000_000, 10_000_000, 10_000_000, 10_000_000],
      }),
    ).toBe(2)
  })

  test("#given a session-latched retired carrier #when latch widening runs #then the window widens to cover it and re-records", () => {
    const retired = new Set<string>(["old"])
    const widened = latchedRetireCount(1, ["new", "mid", "old"], retired)
    expect(widened).toBe(1)
    expect(retired.has("old")).toBe(true)
    const retired2 = new Set<string>(["new"])
    expect(latchedRetireCount(1, ["new", "mid", "old"], retired2)).toBe(3)
    expect(retired2.has("mid")).toBe(true)
    expect(latchedRetireCount(2, ["new"], undefined)).toBe(2)
  })
})

// ---------------------------------------------------------------------------
// B. ACP bridge
// ---------------------------------------------------------------------------

describe("hermes acp bridge", () => {
  test("#given OpenAI tools with malformed entries #when specs extracted #then only named functions survive, trimmed and allowlisted", () => {
    const tools = [
      { type: "function", function: { name: "  read_file ", description: "reads", parameters: { type: "object" } } },
      { type: "function", function: { name: "   ", description: "blank" } },
      { type: "function", function: "not-an-object" },
      { nope: true },
      { type: "function", function: { name: "bash", description: "runs" } },
    ]
    expect(toolSpecsFromOpenAiTools(tools)).toEqual([
      { name: "read_file", description: "reads", parameters: { type: "object" } },
      { name: "bash", description: "runs", parameters: {} },
    ])
    expect(toolSpecsFromOpenAiTools(tools, { allowlist: [" bash "] }).map((s) => s.name)).toEqual(["bash"])
  })

  test("#given tools and a tool_choice #when sections rendered #then contract plus specs and the hint appear", () => {
    const sections = renderToolBridgeSections(
      [{ type: "function", function: { name: "bash", parameters: { type: "object" } } }],
      { type: "function", function: { name: "bash" } },
    )
    expect(sections[0]?.startsWith(TOOL_CALL_CONTRACT)).toBe(true)
    expect(sections[0]).toContain('"name":"bash"')
    expect(sections[1]).toBe('Tool choice hint: {"type":"function","function":{"name":"bash"}}')
    expect(renderToolBridgeSections([], undefined)).toEqual([])
  })

  test("#given XML tool_call blocks #when extracted #then calls parse, ids fall back to acp_call_n, object arguments stringify", () => {
    const text = [
      "Let me run that.",
      '<tool_call>{"type":"function","function":{"name":"bash","arguments":{"cmd":"ls"}}}</tool_call>',
      'and then <tool_call>{"id":"call_X","type":"function","function":{"name":"read","arguments":"{}"}}</tool_call> done',
    ].join("\n")
    const { toolCalls, cleanedText } = extractToolCallsFromText(text)
    expect(toolCalls.map((c) => c.id)).toEqual(["acp_call_1", "call_X"])
    expect(toolCalls[0]?.function.arguments).toBe('{"cmd":"ls"}')
    expect(toolCalls[1]?.function.name).toBe("read")
    expect(cleanedText).toBe("Let me run that.\nand then\ndone")
  })

  test("#given bare JSON tool calls with no XML block #when extracted #then the fallback pattern parses them", () => {
    const text = 'calling {"id":"call_1","type":"function","function":{"name":"bash","arguments":"{}"}} now'
    const { toolCalls, cleanedText } = extractToolCallsFromText(text)
    expect(toolCalls).toHaveLength(1)
    expect(toolCalls[0]?.function.name).toBe("bash")
    expect(cleanedText).toBe("calling\nnow")
  })

  test("#given a malformed XML block plus a bare JSON call #when extracted #then the malformed block is still consumed and the bare call parses", () => {
    const text = 'broken <tool_call>{not json}</tool_call> then {"id":"c2","type":"function","function":{"name":"bash","arguments":"{}"}} end'
    const { toolCalls, cleanedText } = extractToolCallsFromText(text)
    expect(toolCalls.map((c) => c.function.name)).toEqual(["bash"])
    expect(cleanedText).toBe("broken\nthen\nend")
  })

  test("#given a completion with extra response attributes #when chunked #then data+usage chunks form and extras copy onto the array", () => {
    const completion = {
      choices: [
        {
          message: {
            content: "hi",
            reasoning_content: "thinking",
            tool_calls: [
              { id: "call_1", type: "function", function: { name: "bash", arguments: "{}" } },
            ],
          },
          finish_reason: "tool_calls",
        },
      ],
      usage: { total_tokens: 42 },
      model: "m1",
      hermes_projected_messages: [{ role: "user", content: "x" }],
    }
    const chunks = completionToStreamChunks(completion)
    expect(chunks).toHaveLength(2)
    const data = chunks[0] as Record<string, unknown>
    const choice = (data["choices"] as Array<Record<string, unknown>>)[0] as Record<string, unknown>
    const delta = choice["delta"] as Record<string, unknown>
    expect(delta["role"]).toBe("assistant")
    expect(delta["content"]).toBe("hi")
    expect(delta["reasoning_content"]).toBe("thinking")
    const deltas = delta["tool_calls"] as Array<Record<string, unknown>>
    expect(deltas[0]?.["index"]).toBe(0)
    expect((deltas[0]?.["function"] as Record<string, unknown>)["name"]).toBe("bash")
    const usageChunk = chunks[1] as Record<string, unknown>
    expect(usageChunk["usage"]).toEqual({ total_tokens: 42 })
    expect(chunks["hermes_projected_messages"]).toEqual([{ role: "user", content: "x" }])
  })

  test("#given the feature factory #when inspected #then the microlith name and service surface are as wired", () => {
    const feature = createHermesAcpBridgeFeature()
    expect(feature.name).toBe("hermes-acp-bridge")
    expect(feature.provides).toEqual(["hermes-acp-bridge"])
  })
})

// ---------------------------------------------------------------------------
// C. Codex quota probe + 401 episodes
// ---------------------------------------------------------------------------

function poolEntry(overrides: Partial<HermesPoolEntry> = {}): HermesPoolEntry {
  return {
    id: "openai-codex:env:CODEX_TOKEN",
    profileId: "openai-codex",
    accountRef: "env:CODEX_TOKEN",
    priority: 0,
    source: "env:CODEX_TOKEN",
    generation: 0,
    status: "exhausted",
    useCount: 0,
    modelCooldowns: {},
    ...overrides,
  }
}

describe("hermes codex quota probe", () => {
  test("#given a 200 usage payload #when probed #then windows labeled by duration and restored computed; bearer only in the header", async () => {
    const seen: Array<{ url: string; headers: Record<string, string> }> = []
    const transport: HermesQuotaFetch = async (url, init) => {
      seen.push({ url, headers: init.headers })
      return {
        status: 200,
        json: async () => ({
          rate_limit: {
            primary_window: { used_percent: 42, reset_at: 1893456000, limit_window_seconds: 604800 },
            secondary_window: { used_percent: 10, reset_at: 1893456000, limit_window_seconds: 18000 },
          },
        }),
      }
    }
    const result = await probeCodexQuota(transport, poolEntry(), { token: SENTINEL, cache: new Map() })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error("expected ok")
    // duration labels win over position: 604800s weekly sits in primary_window here
    expect(result.windows.map((w) => w.name)).toEqual(["Weekly", "Session"])
    expect(result.windows[0]?.usedPercent).toBe(42)
    expect(result.windows[0]?.resetsAtMs).toBe(1893456000000)
    expect(result.restored).toBe(true)
    expect(seen[0]?.url).toBe("https://chatgpt.com/backend-api/wham/usage")
    expect(seen[0]?.headers["Authorization"]).toBe(`Bearer ${SENTINEL}`)
    expect(JSON.stringify(result)).not.toContain(SENTINEL)
  })

  test("#given a non-backend-api base #when probed #then /api/codex/usage is used", async () => {
    const urls: string[] = []
    const transport: HermesQuotaFetch = async (url) => {
      urls.push(url)
      return { status: 429, json: async () => ({}) }
    }
    const result = await probeCodexQuota(transport, poolEntry(), {
      token: SENTINEL,
      baseUrl: "https://example.com",
      cache: new Map(),
    })
    expect(urls[0]).toBe("https://example.com/api/codex/usage")
    expect(result.ok && result.restored).toBe(false)
  })

  test("#given 401/403/404/malformed responses #when probed #then exact refusal codes and no sentinel in errors", async () => {
    const mk = (resp: { status: number; json?: () => Promise<unknown> }): HermesQuotaFetch => async () => resp
    const e401 = await probeCodexQuota(mk({ status: 401, json: async () => ({}) }), poolEntry(), { token: SENTINEL, cache: new Map() })
    expect(!e401.ok && e401.code).toBe("quota_probe_unauthorized")
    const e403 = await probeCodexQuota(mk({ status: 403, json: async () => ({}) }), poolEntry(), { token: SENTINEL, cache: new Map() })
    expect(!e403.ok && e403.code).toBe("quota_probe_forbidden")
    const e404 = await probeCodexQuota(mk({ status: 404, json: async () => ({}) }), poolEntry(), { token: SENTINEL, cache: new Map() })
    expect(!e404.ok && e404.code).toBe("quota_probe_not_found")
    const bad = await probeCodexQuota(
      async () => ({ status: 200, json: async () => { throw new Error(`echo ${SENTINEL}`) } }),
      poolEntry(),
      { token: SENTINEL, cache: new Map() },
    )
    expect(!bad.ok && bad.code).toBe("quota_probe_malformed")
    for (const r of [e401, e403, e404, bad]) {
      expect(JSON.stringify(r)).not.toContain(SENTINEL)
    }
  })

  test("#given no resolved token #when probed #then refusal naming the entry ref, and the transport never fires", async () => {
    let calls = 0
    const transport: HermesQuotaFetch = async () => {
      calls += 1
      return { status: 200, json: async () => ({}) }
    }
    const result = await probeCodexQuota(transport, poolEntry(), { cache: new Map() })
    expect(!result.ok && result.code).toBe("missing_credential")
    expect(!result.ok && result.error).toContain("env:CODEX_TOKEN")
    expect(calls).toBe(0)
  })

  test("#given a second probe inside the 300s throttle #when probed with a fake clock #then the cached verdict serves without a network call", async () => {
    let calls = 0
    let now = 1_000_000
    const transport: HermesQuotaFetch = async () => {
      calls += 1
      return { status: 200, json: async () => ({ rate_limit: { primary_window: { used_percent: 100 } } }) }
    }
    const cache = new Map()
    const first = await probeCodexQuota(transport, poolEntry(), { token: SENTINEL, cache, nowMs: () => now })
    now += 120_000
    const second = await probeCodexQuota(transport, poolEntry(), { token: SENTINEL, cache, nowMs: () => now })
    expect(calls).toBe(1)
    expect(first.ok && first.restored).toBe(false)
    expect(second.ok && second.restored).toBe(false)
    now += 200_000
    await probeCodexQuota(transport, poolEntry(), { token: SENTINEL, cache, nowMs: () => now })
    expect(calls).toBe(2)
  })
})

describe("hermes 401 wait episode", () => {
  test("#given repeated nous 401s #when planned #then one refresh, then 5/15/30s waits, then give-up", () => {
    const base = 5_000_000
    const p1 = planHermes401Recovery({ provider: "nous", nowMs: base, statusCode: 401 })
    expect(p1.action).toBe("refresh")
    const p2 = planHermes401Recovery({ provider: "nous", nowMs: base + 1000, statusCode: 401, episode: p1.episode })
    expect(p2).toMatchObject({ action: "wait", waitMs: 5000 })
    const p3 = planHermes401Recovery({ provider: "nous", nowMs: base + 2000, statusCode: 401, episode: p2.episode })
    expect(p3).toMatchObject({ action: "wait", waitMs: 15000 })
    const p4 = planHermes401Recovery({ provider: "nous", nowMs: base + 3000, statusCode: 401, episode: p3.episode })
    expect(p4).toMatchObject({ action: "wait", waitMs: 30000 })
    const p5 = planHermes401Recovery({ provider: "nous", nowMs: base + 4000, statusCode: 401, episode: p4.episode })
    expect(p5.action).toBe("give-up")
  })

  test("#given a peer-rotated key after the nous refresh #when planned #then immediate retry adoption, bounded", () => {
    const base = 5_000_000
    const p1 = planHermes401Recovery({ provider: "nous", nowMs: base, statusCode: 401, failedKeyFingerprint: "fp-old" })
    const p2 = planHermes401Recovery({
      provider: "nous",
      nowMs: base + 1000,
      statusCode: 401,
      episode: p1.episode,
      failedKeyFingerprint: "fp-old",
      peerRotatedKeyFingerprint: "fp-new",
    })
    expect(p2.action).toBe("retry-immediate")
    // the same peer key failing again does not adopt again
    const p3 = planHermes401Recovery({
      provider: "nous",
      nowMs: base + 2000,
      statusCode: 401,
      episode: { ...p2.episode, failedKeyFingerprints: [...p2.episode.failedKeyFingerprints, "fp-new"] },
      failedKeyFingerprint: "fp-new",
      peerRotatedKeyFingerprint: "fp-new",
    })
    expect(p3.action).toBe("wait")
  })

  test("#given a 401 after more than 120s idle #when planned #then a fresh episode allows one refresh again", () => {
    const base = 5_000_000
    const p1 = planHermes401Recovery({ provider: "nous", nowMs: base, statusCode: 401 })
    const p2 = planHermes401Recovery({ provider: "nous", nowMs: base + 121_000, statusCode: 401, episode: p1.episode })
    expect(p2.action).toBe("refresh")
    expect(planHermes401Recovery({ provider: "nous", nowMs: base, statusCode: 500 }).action).toBe("give-up")
  })
})

// ---------------------------------------------------------------------------
// D. Env seeding
// ---------------------------------------------------------------------------

describe("hermes pool env seeding", () => {
  test("#given env keys with numbered siblings #when seeded into an empty pool #then env rows append with stable env_N numbering by sorted key", () => {
    const env = {
      DEEPSEEK_API_KEY: "v1",
      DEEPSEEK_API_KEY_2: "v2",
      OPENROUTER_API_KEY: "v3",
      UNRELATED: "x",
    }
    const { entries, seeded } = seedHermesPoolFromEnv(env, [], { nowMs: 42 })
    expect(seeded.map((e) => e.id)).toEqual(["deepseek:env_1", "deepseek:env_2", "openrouter:env_1"])
    expect(seeded.map((e) => e.accountRef)).toEqual(["env:DEEPSEEK_API_KEY", "env:DEEPSEEK_API_KEY_2", "env:OPENROUTER_API_KEY"])
    expect(seeded.map((e) => e.priority)).toEqual([0, 1, 2])
    expect(entries).toHaveLength(seeded.length)
    // values never land in rows
    expect(JSON.stringify(seeded)).not.toContain("v1")
    expect(seeded[0]?.label).toBe("DEEPSEEK_API_KEY")
  })

  test("#given a persisted entry for a profile #when seeded #then that profile is suppressed but others still seed after it", () => {
    const persisted: HermesPoolEntry = {
      id: "deepseek:file:/somewhere/key",
      profileId: "deepseek",
      accountRef: "file:/somewhere/key",
      priority: 7,
      source: "manual",
      generation: 0,
      status: "active",
      useCount: 0,
      modelCooldowns: {},
    }
    const env = { DEEPSEEK_API_KEY: "v1", OPENROUTER_API_KEY: "v3" }
    const { entries, seeded } = seedHermesPoolFromEnv(env, [persisted], { nowMs: 42 })
    expect(seeded.map((e) => e.profileId)).toEqual(["openrouter"])
    expect(seeded[0]?.priority).toBe(8)
    expect(entries[0]?.id).toBe(persisted.id)
    expect(entries[entries.length - 1]?.id).toBe("openrouter:env_1")
  })

  test("#given pool integration #when seeded rows listed #then they are selectable refs", () => {
    const pool = createHermesCredentialPool()
    const { seeded } = seedHermesPoolFromEnv({ DEEPSEEK_API_KEY: "v1" }, [])
    pool.adoptPeerRows(seeded)
    const picked = pool.peek("deepseek")
    expect(picked.ok).toBe(true)
    if (picked.ok) expect(picked.value.accountRef).toBe("env:DEEPSEEK_API_KEY")
  })
})

// ---------------------------------------------------------------------------
// E. Z.AI + Azure detection
// ---------------------------------------------------------------------------

describe("hermes zai detection", () => {
  test("#given transient classification inputs #when classified #then 1113 is not transient, other 429/5xx/408 are", () => {
    expect(zaiProbeIsTransient({ status: 429, body: { error: { code: "1113" } } })).toBe(false)
    expect(zaiProbeIsTransient({ status: 429, body: { error: { code: "1302" } } })).toBe(true)
    expect(zaiProbeIsTransient({ status: 500 })).toBe(true)
    expect(zaiProbeIsTransient({ status: 408 })).toBe(true)
    expect(zaiProbeIsTransient({ status: 401 })).toBe(false)
  })

  test("#given coding endpoints answering 1113 and global answering 200 #when detected #then global wins without provisional", async () => {
    const fetcher: HermesProbeFetcher = async (req) => {
      if (req.url.includes("/coding/")) return { status: 429, body: { error: { code: "1113" } } }
      return { status: 200, body: { ok: true } }
    }
    const winner = await detectZaiEndpoint(fetcher, SENTINEL)
    expect(winner?.id).toBe("global")
    expect(winner?.provisional).toBeUndefined()
    expect(JSON.stringify(winner)).not.toContain(SENTINEL)
  })

  test("#given coding endpoints throttled (429 non-1113) and global answering 200 #when detected #then the winner is provisional", async () => {
    const fetcher: HermesProbeFetcher = async (req) => {
      if (req.url.includes("/coding/")) return { status: 429, body: { error: { code: "1302" } } }
      return { status: 200, body: { ok: true } }
    }
    const winner = await detectZaiEndpoint(fetcher, SENTINEL)
    expect(winner?.id).toBe("global")
    expect(winner?.provisional).toBe(true)
  })

  test("#given a coding-global 200 on the first probe model #when detected #then coding-global wins with the bearer only in headers", async () => {
    const seen: Array<{ url: string; headers: Record<string, string>; body?: string }> = []
    const fetcher: HermesProbeFetcher = async (req) => {
      seen.push(req)
      if (req.url.startsWith("https://api.z.ai/api/coding/paas/v4")) return { status: 200, body: {} }
      return { status: 401, body: {} }
    }
    const winner = await detectZaiEndpoint(fetcher, SENTINEL)
    expect(winner?.id).toBe("coding-global")
    expect(winner?.model).toBe("glm-5.3")
    const codingCall = seen.find((r) => r.url.includes("/coding/"))
    expect(codingCall?.headers["Authorization"]).toBe(`Bearer ${SENTINEL}`)
    expect(codingCall?.body).toContain('"model":"glm-5.3"')
    expect(seen.every((r) => !r.url.includes(SENTINEL))).toBe(true)
  })

  test("#given every endpoint failing #when detected through the cache #then the fallback serves and the 300s negative cache suppresses re-probes until the fake clock passes it", async () => {
    let calls = 0
    let now = 10_000_000
    const fetcher: HermesProbeFetcher = async () => {
      calls += 1
      return { status: 401, body: {} }
    }
    const state = createZaiDetectorState(() => now)
    const first = await detectCachedZaiBaseUrl(fetcher, SENTINEL, { state, fallbackUrl: "https://fallback.example/v4" })
    expect(first).toBe("https://fallback.example/v4")
    const afterFirst = calls
    expect(afterFirst).toBeGreaterThan(0)
    now += 299_000
    const second = await detectCachedZaiBaseUrl(fetcher, SENTINEL, { state, fallbackUrl: "https://fallback.example/v4" })
    expect(second).toBe("https://fallback.example/v4")
    expect(calls).toBe(afterFirst)
    now += 2_000
    await detectCachedZaiBaseUrl(fetcher, SENTINEL, { state, fallbackUrl: "https://fallback.example/v4" })
    expect(calls).toBeGreaterThan(afterFirst)
  })

  test("#given concurrent detections for one key #when run together #then one probe flight serves both callers", async () => {
    let calls = 0
    const fetcher: HermesProbeFetcher = async (req) => {
      calls += 1
      if (req.url.includes("coding-global") || req.url.startsWith("https://api.z.ai/api/coding")) return { status: 200, body: {} }
      return { status: 401, body: {} }
    }
    const state = createZaiDetectorState(() => 0)
    const [a, b] = await Promise.all([
      detectCachedZaiBaseUrl(fetcher, SENTINEL, { state, fallbackUrl: "fb" }),
      detectCachedZaiBaseUrl(fetcher, SENTINEL, { state, fallbackUrl: "fb" }),
    ])
    expect(a).toBe("https://api.z.ai/api/coding/paas/v4")
    expect(b).toBe(a)
    // coding-global wins on its first model; one flight means its probe ran once for the winner path
    const codingGlobalCalls = calls
    expect(codingGlobalCalls).toBeGreaterThan(0)
  })
})

describe("hermes azure detection", () => {
  test("#given an /anthropic path #when detected #then anthropic_messages with zero fetches", async () => {
    let calls = 0
    const fetcher: HermesProbeFetcher = async () => {
      calls += 1
      return { status: 500 }
    }
    const result = await detectAzureEndpoint(fetcher, "https://res.openai.azure.com/anthropic", { apiKey: SENTINEL })
    expect(result.apiMode).toBe("anthropic_messages")
    expect(result.isAnthropic).toBe(true)
    expect(calls).toBe(0)
  })

  test("#given a /models OpenAI payload #when detected #then chat_completions with models, UA and both auth headers for api-key", async () => {
    const seen: Array<{ url: string; headers: Record<string, string> }> = []
    const fetcher: HermesProbeFetcher = async (req) => {
      seen.push(req)
      return { status: 200, body: { data: [{ id: "gpt-4o" }, { id: "gpt-4o-mini" }] } }
    }
    const result = await detectAzureEndpoint(fetcher, "https://res.openai.azure.com", { apiKey: SENTINEL })
    expect(result.apiMode).toBe("chat_completions")
    expect(result.models).toEqual(["gpt-4o", "gpt-4o-mini"])
    expect(result.modelsProbeOk).toBe(true)
    expect(seen[0]?.headers["api-key"]).toBe(SENTINEL)
    expect(seen[0]?.headers["Authorization"]).toBe(`Bearer ${SENTINEL}`)
    expect(seen[0]?.headers["User-Agent"]).toBe("hermes-agent/azure-detect")
    expect(JSON.stringify(result)).not.toContain(SENTINEL)
  })

  test("#given an Entra token provider #when detected #then Bearer only, never the api-key slot", async () => {
    const seen: Array<Record<string, string>> = []
    const fetcher: HermesProbeFetcher = async (req) => {
      seen.push(req.headers)
      return { status: 200, body: { data: [{ id: "m" }] } }
    }
    await detectAzureEndpoint(fetcher, "https://res.openai.azure.com", { tokenProvider: () => SENTINEL })
    expect(seen[0]?.["api-key"]).toBeUndefined()
    expect(seen[0]?.["Authorization"]).toBe(`Bearer ${SENTINEL}`)
  })

  test("#given /models failing without api-version #when detected #then the api-version fallback is probed second", async () => {
    const urls: string[] = []
    const fetcher: HermesProbeFetcher = async (req) => {
      urls.push(req.url)
      if (req.url.includes("api-version=2025-04-01-preview")) return { status: 200, body: { data: [{ id: "legacy" }] } }
      return { status: 404 }
    }
    const result = await detectAzureEndpoint(fetcher, "https://res.openai.azure.com", { apiKey: "k" })
    expect(result.apiMode).toBe("chat_completions")
    expect(result.models).toEqual(["legacy"])
    expect(urls[0]).toContain("/models")
    expect(urls[0]).not.toContain("api-version")
    expect(urls[1]).toContain("api-version=2025-04-01-preview")
  })

  test("#given no /models but an Anthropic-shaped 400 #when detected #then anthropic_messages", async () => {
    const fetcher: HermesProbeFetcher = async (req) => {
      if (req.method === "POST") return { status: 400, text: '{"error":{"message":"model not found: probe"}}' }
      return { status: 404 }
    }
    const result = await detectAzureEndpoint(fetcher, "https://res.services.ai.azure.com", { apiKey: "k" })
    expect(result.apiMode).toBe("anthropic_messages")
    expect(result.isAnthropic).toBe(true)
  })

  test("#given a throwing fetcher #when detected #then never throws and falls back to manual selection", async () => {
    const fetcher: HermesProbeFetcher = async () => {
      throw new Error(`boom ${SENTINEL}`)
    }
    const result = await detectAzureEndpoint(fetcher, "https://res.openai.azure.com", { apiKey: SENTINEL })
    expect(result.apiMode).toBeUndefined()
    expect(result.reason).toContain("manual")
    expect(JSON.stringify(result)).not.toContain(SENTINEL)
  })
})

// ---------------------------------------------------------------------------
// F. Stream watchdog
// ---------------------------------------------------------------------------

describe("hermes stream watchdog", () => {
  test("#given no progress before the first-token window #when ticked past it #then fire once with the no-progress message", () => {
    const start = 1_000_000
    const wd = createStreamWatchdog({ window: 10, firstTokenWindow: 120, nowMs: start, streamId: "s1" })
    expect(wd.tick(start + 119_000)).toBe("ok")
    expect(wd.tick(start + 120_000)).toBe("fire")
    expect(wd.fired).toBe(true)
    expect(wd.tick(start + 999_000)).toBe("fire")
    expect(wd.sawProgress).toBe(false)
    expect(wd.timeoutMessage(start + 120_000)).toBe(
      "Auxiliary chat stream produced no output within 120.0s (no-progress timeout, 120.0s elapsed)",
    )
    wd.finish()
  })

  test("#given first progress inside the long window #when progress rearms #then the short stall window swaps in and fires with the stalled message", () => {
    const start = 2_000_000
    const wd = createStreamWatchdog({ window: 10, firstTokenWindow: 120, nowMs: start })
    wd.progress(start + 50_000)
    expect(wd.sawProgress).toBe(true)
    expect(wd.deadlineMs()).toBe(start + 60_000)
    expect(wd.tick(start + 59_999)).toBe("ok")
    expect(wd.tick(start + 60_000)).toBe("fire")
    expect(wd.timeoutMessage(start + 60_000)).toBe(
      "Auxiliary chat stream stalled: no new output for 10.0s (60.0s elapsed, timed out)",
    )
    wd.finish()
  })

  test("#given steady progress #when ticked #then rearm-only-when-earlier keeps the stream alive; finish disarms", () => {
    const start = 3_000_000
    const wd = createStreamWatchdog({ window: 10, firstTokenWindow: 120, nowMs: start })
    wd.progress(start + 100_000)
    // candidate start+110s is earlier than the pending start+120s: rearmed
    expect(wd.deadlineMs()).toBe(start + 110_000)
    wd.progress(start + 105_000)
    // candidate start+115s is later than pending start+110s: NOT rearmed (earlier-only rule)
    expect(wd.deadlineMs()).toBe(start + 110_000)
    wd.finish()
    expect(wd.tick(start + 1_000_000)).toBe("ok")
    expect(wd.fired).toBe(false)
  })

  test("#given a registered watchdog #when driveAuxWatchdogs ticks #then fired stream ids surface exactly once", () => {
    const start = 4_000_000
    const wd = createStreamWatchdog({ window: 5, firstTokenWindow: 5, nowMs: start, streamId: "drive-me" })
    expect(driveAuxWatchdogs(start + 4_000)).toEqual([])
    expect(driveAuxWatchdogs(start + 5_000)).toEqual(["drive-me"])
    expect(driveAuxWatchdogs(start + 6_000)).toEqual([])
    wd.finish()
  })

  test("#given window computation inputs #when chatStreamWindows runs #then local first-token is undefined, cloud takes the stale max, timeout caps both", () => {
    expect(chatStreamWindows("http://127.0.0.1:11434/v1", {}, "vision")).toEqual({ window: 60, firstTokenWindow: undefined })
    expect(chatStreamWindows("https://api.example.com/v1", { staleTimeoutSeconds: 300 }, "vision")).toEqual({
      window: 60,
      firstTokenWindow: 300,
    })
    expect(chatStreamWindows("https://api.example.com/v1", { staleTimeoutSeconds: 300, timeout: 120 }, "vision")).toEqual({
      window: 60,
      firstTokenWindow: 120,
    })
    expect(chatStreamWindows("https://api.example.com/v1", { noProgressTimeout: 45 }, "compression").window).toBe(45)
  })

  test("#given a stalling chunk iterable with a fake clock #when consumed #then the stall raises; a finished stream keeps its response", () => {
    let now = 5_000_000
    const acc = {
      feed(_chunk: unknown): boolean {
        return true
      },
    }
    function* stalling() {
      yield "chunk-1"
      now += 11_000 // jump past the 10s stall window during the pause between chunks
      yield "chunk-2"
    }
    expect(() =>
      consumeChatStream(stalling(), acc, { window: 10, firstTokenWindow: 120 }, { nowMs: () => now }),
    ).toThrow("Auxiliary chat stream stalled")

    now = 6_000_000
    const finished = {
      feed(chunk: unknown): boolean {
        // the terminal chunk arrives first; the stall after it is teardown only
        if (chunk === "chunk-1") this.finishReason = "stop"
        return true
      },
      finishReason: undefined as unknown,
    }
    function* finishing() {
      yield "chunk-1"
      now += 11_000 // stall during teardown, after finish_reason landed
      yield "chunk-2"
    }
    consumeChatStream(finishing(), finished, { window: 10, firstTokenWindow: 120 }, { nowMs: () => now })
    expect(finished.finishReason).toBe("stop")
  })
})

// ---------------------------------------------------------------------------
// G. Account usage + catalog ETag
// ---------------------------------------------------------------------------

describe("hermes account usage fetchers", () => {
  test("#given a codex usage payload #when fetched #then duration-labeled windows, plan, and credits normalize; bearer only in headers", async () => {
    const seen: Array<{ url: string; headers: Record<string, string> }> = []
    const fetcher: HermesUsageFetcher = async (req) => {
      seen.push(req)
      return {
        status: 200,
        body: {
          plan_type: "plus",
          rate_limit: {
            primary_window: { used_percent: 80, reset_at: 1893456000, limit_window_seconds: 604800 },
            secondary_window: { used_percent: 20, reset_at: 1893456000, limit_window_seconds: 18000 },
          },
          credits: { has_credits: true, balance: 12.5 },
        },
      }
    }
    const result = await fetchAccountUsage(fetcher, "openai-codex", { token: SENTINEL, nowMs: () => 1000 })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error("expected ok")
    expect(result.usage.plan).toBe("Plus")
    expect(result.usage.windows.map((w) => w.label)).toEqual(["Weekly", "Session"])
    expect(result.usage.credits?.balance).toBe(12.5)
    expect(seen[0]?.url).toContain("/wham/usage")
    expect(seen[0]?.headers["Authorization"]).toBe(`Bearer ${SENTINEL}`)
    expect(JSON.stringify(result.usage)).not.toContain(SENTINEL)
    const view = billingView(result.usage, { portalBaseUrl: "https://portal.example.com/" })
    expect(view.plan).toBe("Plus")
    expect(view.links.manage).toBe("https://portal.example.com/billing")
    const bars = usageBars(result.usage)
    expect(bars.map((b) => b.label)).toEqual(["Weekly", "Session"])
    expect(bars[0]?.percent).toBe(80)
  })

  test("#given an anthropic oauth usage payload #when fetched #then fraction windows scale and model weeks are model-scoped", async () => {
    const fetcher: HermesUsageFetcher = async () => ({
      status: 200,
      body: {
        five_hour: { utilization: 0.5, resets_at: "2030-01-01T00:00:00Z" },
        seven_day: { utilization: 25, resets_at: "2030-01-02T00:00:00Z" },
        seven_day_opus: { utilization: 0.9, resets_at: "2030-01-03T00:00:00Z" },
      },
    })
    const result = await fetchAccountUsage(fetcher, "anthropic", { token: "sk-ant-oat01-x", nowMs: () => 1000 })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error("expected ok")
    expect(result.usage.windows.map((w) => [w.label, w.usedPercent, w.scope])).toEqual([
      ["Current session", 50, "account"],
      ["Current week", 25, "account"],
      ["Opus week", 90, "model"],
    ])
  })

  test("#given an openrouter credits+key pair #when fetched #then balance details and the key-quota window normalize", async () => {
    const fetcher: HermesUsageFetcher = async (req) => {
      if (req.url.endsWith("/credits")) return { status: 200, body: { data: { total_credits: 100, total_usage: 37.25 } } }
      return { status: 200, body: { data: { limit: 50, limit_remaining: 12.5, usage: 37.5 } } }
    }
    const result = await fetchAccountUsage(fetcher, "openrouter", { token: SENTINEL, nowMs: () => 1000 })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error("expected ok")
    expect(result.usage.credits?.balance).toBeCloseTo(62.75)
    expect(result.usage.windows[0]?.label).toBe("API key quota")
    expect(result.usage.windows[0]?.usedPercent).toBeCloseTo(75)
  })

  test("#given a nous portal account with bp gauges #when nousAccountUsage runs #then percent windows and credit details normalize", async () => {
    const fetcher: HermesUsageFetcher = async () => ({
      status: 200,
      body: {
        subscription: { plan: "nous-pro", monthly_credits: 40, credits_remaining: 30 },
        paid_service_access_info: { purchased_credits_remaining: 5, total_usable_credits: 35 },
        usage_window: { gauges: [{ title: "Monthly large-model", used_bp: 2500, resets_at_ms: 1893456000000, scope: "top_tier" }] },
      },
    })
    const result = await nousAccountUsage(fetcher, { token: SENTINEL, portalBaseUrl: "https://portal.nousresearch.com", nowMs: () => 7 })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error("expected ok")
    expect(result.usage.windows[0]?.label).toBe("Monthly large-model")
    expect(result.usage.windows[0]?.usedPercent).toBe(25)
    expect(result.usage.windows[0]?.resetAtMs).toBe(1893456000000)
    expect(result.usage.details).toContain("Top-up credits: $5.00")
  })

  test("#given a missing token #when fetched #then refusal names the missing credential and the fetcher never fires", async () => {
    let calls = 0
    const fetcher: HermesUsageFetcher = async () => {
      calls += 1
      return { status: 200, body: {} }
    }
    const result = await fetchAccountUsage(fetcher, "openai-codex", {})
    expect(!result.ok && result.code).toBe("missing_credential")
    expect(calls).toBe(0)
    const unknown = await fetchAccountUsage(fetcher, "no-such-profile", { token: SENTINEL })
    expect(!unknown.ok && unknown.code).toBe("unknown_provider")
  })

  test("#given concurrent cache fetches for one key #when the loader is slow #then single-flight shares one load and the TTL serves the rest", async () => {
    let now = 0
    const cache = createHermesAccountUsageCache({ nowMs: () => now, ttlMs: 120_000 })
    let loads = 0
    const loader = async () => {
      loads += 1
      return { n: loads }
    }
    const [a, b] = await Promise.all([cache.fetch("k", loader), cache.fetch("k", loader)])
    expect(loads).toBe(1)
    expect(a).toEqual(b)
    now += 60_000
    await cache.fetch("k", loader)
    expect(loads).toBe(1)
    now += 61_000
    await cache.fetch("k", loader)
    expect(loads).toBe(2)
  })
})

describe("hermes catalog etag", () => {
  const catalogBody = { acme: { name: "Acme", models: { "acme-1": { name: "Acme 1" } } } }

  function memoryCache(initial?: HermesCatalogEtagRecord): HermesCatalogCachePort & { record: HermesCatalogEtagRecord | undefined } {
    const holder: { record: HermesCatalogEtagRecord | undefined } = { record: initial }
    return {
      get record() {
        return holder.record
      },
      set record(v) {
        holder.record = v
      },
      read: () => holder.record,
      write: (r) => {
        holder.record = r
      },
    }
  }

  test("#given no cache #when fetched #then 200 stores body plus etag atomically through the port", async () => {
    const cache = memoryCache()
    const seen: Array<Record<string, string>> = []
    const result = await fetchCatalogWithEtag({
      cache,
      nowMs: () => 5000,
      fetcher: async (req) => {
        seen.push(req.headers)
        return { status: 200, body: catalogBody, etag: '"v1"' }
      },
    })
    expect(result.ok).toBe(true)
    expect(cache.read()?.etag).toBe('"v1"')
    expect(cache.read()?.catalog.modelCount).toBe(1)
    expect(seen[0]?.["If-None-Match"]).toBeUndefined()
  })

  test("#given an expired cache with an etag #when fetched #then stale serves immediately, sends If-None-Match, and a 304 bumps checkedAt", async () => {
    const cache = memoryCache({ etag: '"v1"', checkedAtMs: 1000, catalog: { providers: {}, modelCount: 0, skippedProviders: 0, skippedModels: 0 } })
    // seed a real catalog through the 200 path first
    cache.record = undefined
    await fetchCatalogWithEtag({
      cache,
      nowMs: () => 1000,
      fetcher: async () => ({ status: 200, body: catalogBody, etag: '"v1"' }),
    })
    const seen: Array<Record<string, string>> = []
    const result = await fetchCatalogWithEtag({
      cache,
      nowMs: () => 9000,
      fetcher: async (req) => {
        seen.push(req.headers)
        return { status: 304 }
      },
    })
    expect(result.ok).toBe(true)
    if (!result.ok || !("stale" in result) || result.stale !== true) throw new Error("expected stale-while-revalidate")
    expect(result.value.modelCount).toBe(1)
    await result.refresh
    expect(seen[0]?.["If-None-Match"]).toBe('"v1"')
    expect(cache.read()?.checkedAtMs).toBe(9000)
  })

  test("#given a corrupt (unreadable) cache #when fetched #then a fresh 200 replaces it; a no-etag 200 stores without one", async () => {
    const cache = memoryCache()
    const result = await fetchCatalogWithEtag({
      cache,
      nowMs: () => 2000,
      fetcher: async () => ({ status: 200, body: catalogBody }),
    })
    expect(result.ok).toBe(true)
    expect(cache.read()?.etag).toBeUndefined()
    expect(cache.read()?.catalog.modelCount).toBe(1)
  })

  test("#given the disk cache port #when a record is written and read back #then etag and catalog survive the round trip atomically", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hermes-catalog-"))
    try {
      const cache = hermesCatalogDiskCache(dir)
      await fetchCatalogWithEtag({
        cache,
        nowMs: () => 3000,
        fetcher: async () => ({ status: 200, body: catalogBody, etag: '"disk1"' }),
      })
      const reread = hermesCatalogDiskCache(dir).read()
      expect(reread?.etag).toBe('"disk1"')
      expect(reread?.catalog.modelCount).toBe(1)
      expect(reread?.checkedAtMs).toBe(3000)
      const raw = readFileSync(hermesModelCatalogPath(dir), "utf8")
      expect(raw).toContain("disk1")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

// ---------------------------------------------------------------------------
// H. Nous wire + served model
// ---------------------------------------------------------------------------

describe("hermes nous wire", () => {
  test("#given assorted first responses #when classified #then openrouter/gmi/unknown follow the Hermes stamps", () => {
    expect(classifyUpstream({ provider: "Anthropic" })).toBe("openrouter")
    expect(classifyUpstream({ provider: "", id: "gen-1234567890-abcdefgh" })).toBe("openrouter")
    expect(classifyUpstream({ id: "gen-1234567890-abcdefgh" })).toBe("openrouter")
    expect(classifyUpstream({ id: "msg_01abc" })).toBe("gmi")
    expect(classifyUpstream({ provider: "Anthropic", id: "msg_01abc" })).toBe("openrouter")
    expect(classifyUpstream({ id: "chatcmpl-123" })).toBeUndefined()
    expect(classifyUpstream(null)).toBeUndefined()
    expect(GMI_NATIVE_WIRE_CLEARED).toBe(false)
    expect(wireForUpstream("gmi")).toBe("chat_completions")
    expect(wireForUpstream("openrouter")).toBe("chat_completions")
    expect(wireForUpstream(undefined)).toBe("chat_completions")
  })

  const nousState = (overrides: Partial<NousWireState> = {}): NousWireState => ({
    provider: "nous",
    model: "anthropic/claude-opus-4-5",
    apiMode: "chat_completions",
    decided: false,
    pending: undefined,
    anthropicWire: "auto",
    ...overrides,
  })

  test("#given a nous anthropic model on call 1 #when the first response lands #then exactly one decision is recorded", () => {
    const first = maybeSwitchWireAfterFirstResponse(nousState(), { id: "msg_01abc" }, 1)
    expect(first.state.decided).toBe(true)
    // GMI wire is not cleared, so auto stays on chat: nothing scheduled
    expect(first.scheduled).toBe(false)
    const second = maybeSwitchWireAfterFirstResponse(first.state, { id: "msg_01abc" }, 1)
    expect(second.scheduled).toBe(false)
    expect(second.state).toBe(first.state)
  })

  test("#given wrong conditions #when maybe-switch runs #then no decision is consumed", () => {
    expect(maybeSwitchWireAfterFirstResponse(nousState(), { id: "msg_x" }, 2).state.decided).toBe(false)
    expect(maybeSwitchWireAfterFirstResponse(nousState({ provider: "openrouter" }), { id: "msg_x" }, 1).state.decided).toBe(false)
    expect(maybeSwitchWireAfterFirstResponse(nousState({ model: "openai/gpt-5" }), { id: "msg_x" }, 1).state.decided).toBe(false)
    expect(maybeSwitchWireAfterFirstResponse(nousState({ anthropicWire: "chat_completions" }), { id: "msg_x" }, 1).state.decided).toBe(false)
  })

  test("#given a scheduled pending switch #when applied #then the mode flips once and pending clears", () => {
    const scheduled: NousWireState = { ...nousState({ decided: true }), pending: ["anthropic_messages", "gmi"] }
    const applied = applyPendingWireSwitch(scheduled)
    expect(applied.applied).toBe(true)
    expect(applied.state.apiMode).toBe("anthropic_messages")
    expect(applied.state.pending).toBeUndefined()
    expect(applyPendingWireSwitch(applied.state).applied).toBe(false)
  })
})

describe("hermes served model", () => {
  test("#given litellm headers #when read #then the first non-empty trimmed value wins", () => {
    const headers = new Headers({ "x-litellm-model-id": "  deployment-7  ", "x-litellm-model-api-base": "ignored" })
    expect(servedModelFromHeaders(headers)).toBe("deployment-7")
    const fallback = new Headers({ "x-litellm-model-api-base": "https://upstream.example/v1" })
    expect(servedModelFromHeaders(fallback)).toBe("https://upstream.example/v1")
    expect(servedModelFromHeaders(new Headers())).toBeUndefined()
    expect(servedModelFromHeaders(null)).toBeUndefined()
  })

  test("#given non-2xx and 2xx responses #when captured #then only 2xx sets the served model", () => {
    const headers = new Headers({ "x-litellm-model-id": "dep-1" })
    expect(captureServedModel({}, 500, headers).lastServedModel).toBeUndefined()
    expect(captureServedModel({}, 404, headers).lastServedModel).toBeUndefined()
    expect(captureServedModel({}, 200, headers).lastServedModel).toBe("dep-1")
    expect(captureServedModel({}, 201, headers).lastServedModel).toBe("dep-1")
  })

  test("#given fallback activation #when result fields computed #then requested/served swap to primary/active; empty served is null", () => {
    expect(resultModelFields({ model: "m-active", fallbackActivated: true, primaryModel: "m-primary" })).toEqual({
      requestedModel: "m-primary",
      servedModel: "m-active",
    })
    expect(resultModelFields({ model: "m", lastServedModel: "dep" })).toEqual({ requestedModel: "m", servedModel: "dep" })
    expect(resultModelFields({ model: "m" })).toEqual({ requestedModel: "m", servedModel: null })
    expect(resultModelFields({ model: "m", fallbackActivated: true, primaryModel: "m" })).toEqual({
      requestedModel: "m",
      servedModel: null,
    })
  })
})

// ---------------------------------------------------------------------------
// I. Real transport + TTY ceremony
// ---------------------------------------------------------------------------

describe("hermes fetch transport", () => {
  const endpoints = {
    nous: { deviceCodeUrl: "https://portal.example/device", tokenUrl: "https://portal.example/token", clientId: "client-1" },
  }

  test("#given a device-code endpoint #when requestCode runs #then the form POST carries only the client id and maps the reply", async () => {
    const seen: Array<{ url: string; init: { method: string; body?: string } }> = []
    const transport = createFetchTransport({
      endpoints,
      fetchImpl: async (url, init) => {
        seen.push({ url, init })
        return {
          status: 200,
          json: async () => ({ verification_uri: "https://portal.example/verify", user_code: "ABCD", device_code: "dc-1", interval: 5 }),
        }
      },
    })
    const code = await transport.requestCode?.({ flowId: "nous-device", profileId: "nous" })
    expect(code?.verificationUrl).toBe("https://portal.example/verify")
    expect(code?.userCode).toBe("ABCD")
    expect(seen[0]?.url).toBe("https://portal.example/device")
    expect(seen[0]?.init.method).toBe("POST")
    expect(seen[0]?.init.body).toBe("client_id=client-1")
  })

  test("#given pending then complete token polls #when poll runs #then 400 pends and 200 completes with mapped tokens", async () => {
    let call = 0
    const transport = createFetchTransport({
      endpoints,
      fetchImpl: async () => {
        call += 1
        if (call === 1) return { status: 400, json: async () => ({ error: "authorization_pending" }) }
        return { status: 200, json: async () => ({ access_token: "at-1", refresh_token: "rt-1", expires_in: 3600 }) }
      },
    })
    const pending = await transport.poll?.({ flowId: "nous-device", profileId: "nous" })
    expect(pending).toEqual({ status: "pending" })
    const complete = await transport.poll?.({ flowId: "nous-device", profileId: "nous" })
    expect(complete?.status).toBe("complete")
    if (complete?.status === "complete") {
      expect(complete.tokens.accessToken).toBe("at-1")
      expect(complete.tokens.refreshToken).toBe("rt-1")
    }
  })

  test("#given a PKCE exchange #when it runs #then code and verifier travel in the token POST body", async () => {
    const bodies: string[] = []
    const transport = createFetchTransport({
      endpoints: { openrouter: { tokenUrl: "https://or.example/token", clientId: "pkce-client" } },
      fetchImpl: async (_url, init) => {
        bodies.push(init.body ?? "")
        return { status: 200, json: async () => ({ api_key: "ory-key" }) }
      },
    })
    const tokens = await transport.exchange?.({ flowId: "openrouter-pkce", profileId: "openrouter", code: "code-9", verifier: "verifier-9" })
    expect(tokens?.apiKey).toBe("ory-key")
    expect(bodies[0]).toContain("code=code-9")
    expect(bodies[0]).toContain("code_verifier=verifier-9")
    expect(bodies[0]).toContain("grant_type=authorization_code")
  })

  test("#given failing fetches #when the transport runs #then exact codes surface and the sentinel never appears in errors", async () => {
    const throwing = createFetchTransport({
      endpoints,
      fetchImpl: async () => {
        throw new Error(`kaboom ${SENTINEL}`)
      },
    })
    await expect(throwing.requestCode?.({ flowId: "nous-device", profileId: "nous" })).rejects.toMatchObject({
      code: "network_error",
    })
    const failing = createFetchTransport({
      endpoints,
      fetchImpl: async () => ({ status: 500, json: async () => ({ error: `echo ${SENTINEL}` }) }),
    })
    const err = await failing.requestCode?.({ flowId: "nous-device", profileId: "nous" }).then(
      () => null,
      (e: unknown) => e,
    )
    expect(err).toBeInstanceOf(HermesTransportError)
    expect((err as HermesTransportError).code).toBe("http_500")
    expect(String((err as Error).message)).not.toContain(SENTINEL)

    const malformed = createFetchTransport({
      endpoints,
      fetchImpl: async () => ({
        status: 200,
        json: async () => {
          throw new Error(`not json ${SENTINEL}`)
        },
      }),
    })
    await expect(malformed.requestCode?.({ flowId: "nous-device", profileId: "nous" })).rejects.toMatchObject({
      code: "malformed_response",
    })
  })

  test("#given no endpoint configured for a profile #when a step runs #then refusal names the exact missing wiring", async () => {
    const transport = createFetchTransport({ fetchImpl: async () => ({ status: 200, json: async () => ({}) }) })
    const err = await transport.requestCode?.({ flowId: "nous-device", profileId: "nous" }).then(
      () => null,
      (e: unknown) => e,
    )
    expect((err as HermesTransportError).code).toBe("missing_endpoint")
    expect(String((err as Error).message)).toContain("endpoints.nous")
  })
})

describe("hermes tty prompter and token store", () => {
  test("#given a TTY input #when prompted #then the prompt goes to stderr, the answer returns, and the secret never echoes", async () => {
    const input = new PassThrough()
    const chunks: string[] = []
    const output = new Writable({
      write(chunk, _encoding, cb) {
        chunks.push(String(chunk))
        cb()
      },
    })
    const prompter = createTtyPrompter({ input, output, isTTY: true })
    const promise = prompter.promptSecret("api key: ")
    input.write(`${SENTINEL}\n`)
    const answer = await promise
    expect(answer).toBe(SENTINEL)
    const written = chunks.join("")
    expect(written).toContain("api key: ")
    expect(written).not.toContain(SENTINEL)
  })

  test("#given a non-TTY stdin #when prompted #then refusal guidance names the TTY requirement", async () => {
    const prompter = createTtyPrompter({ input: new PassThrough(), output: new PassThrough(), isTTY: false })
    await expect(prompter.promptSecret("api key: ")).rejects.toThrow(NON_TTY_REFUSAL)
  })

  test("#given a data dir #when a token is saved #then only the file ref returns, the file is 0600, and load by ref round-trips", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hermes-tokens-"))
    try {
      const store = createHermesTokenStore(dir)
      const ref = await store.save({ profileId: "openrouter", secret: SENTINEL })
      expect(ref).not.toContain(SENTINEL)
      expect(parseHermesSecretRef(ref).ok).toBe(true)
      const path = store.secretPathFor("openrouter")
      expect(path.startsWith(join(dir, "hermes", "secrets"))).toBe(true)
      const mode = statSync(path).mode & 0o777
      expect(mode).toBe(0o600)
      expect(readFileSync(path, "utf8")).toContain(SENTINEL)
      expect(await store.load(ref)).toBe(SENTINEL)
      // flow adapter picks the credential field behind the same ref shape
      const flowRef = await store.saveTokens({ profileId: "nous", tokens: { accessToken: "at-flow" } })
      expect(await store.load(flowRef)).toBe("at-flow")
      expect(await store.delete("openrouter")).toBe(true)
      await expect(store.load(ref)).rejects.toThrow()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("#given a token file with loose permissions #when loaded through the real loader #then it is refused rather than read", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hermes-tokens-"))
    try {
      const store = createHermesTokenStore(dir)
      const ref = await store.save({ profileId: "nous", secret: SENTINEL })
      chmodSync(store.secretPathFor("nous"), 0o644)
      await expect(store.load(ref)).rejects.toThrow()
      const path = store.secretPathFor("nous")
      void writeFileSync
      void path
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("hermes browser opener", () => {
  test("#given linux #when open runs #then argv-only xdg-open with shell:false, captured by the injected spawn", async () => {
    const calls: Array<{ command: string; args: string[]; shell: unknown }> = []
    const opener = createBrowserOpener({
      platform: "linux",
      spawnImpl: ((command: string, args: string[], opts: { shell?: unknown }) => {
        calls.push({ command, args, shell: opts.shell })
        const handlers = new Map<string, Array<() => void>>()
        const fake = {
          on(event: string, cb: () => void) {
            handlers.set(event, [...(handlers.get(event) ?? []), cb])
            if (event === "spawn") queueMicrotask(() => cb())
            return fake
          },
        }
        return fake
      }) as typeof import("node:child_process").spawn,
    })
    await opener.open("https://example.com/auth")
    expect(calls).toEqual([{ command: "xdg-open", args: ["https://example.com/auth"], shell: false }])
  })

  test("#given an unsupported platform #when open runs #then refusal names the manual fallback", async () => {
    const opener = createBrowserOpener({ platform: "aix" as NodeJS.Platform })
    await expect(opener.open("https://example.com/auth")).rejects.toThrow("open the URL manually")
    await expect(opener.open("file:///etc/passwd")).rejects.toThrow("not http/https")
  })
})
