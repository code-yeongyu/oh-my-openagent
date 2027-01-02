import { describe, expect, test } from "bun:test"
import {
  DEVIN_SWE2_SERVED_LANES,
  isUnservedDevinSWE2Selector,
  isClaudeFable5Model,
  isClaudeOpus46Model,
  isClaudeOpus47Model,
  isClaudeOpus47OrLaterModel,
  isClaudeFableOrMythosModel,
  isClaudeOpus48Model,
  isClaudeOpus5Model,
  isGeminiModel,
  isGlmModel,
  isGptModel,
  isGpt6AstraModel,
  isGrok45Model,
  isGrok46Model,
  isKimiK2CodeModel,
  isKimiK2Model,
  isKimiK27Model,
  isKimiK28Model,
  isKimiK3Model,
  isKimiK31Model,
  isMiniMaxModel,
  isSWE2Model,
} from "./model-family-detectors"

describe("model family detectors", () => {
  test("#given supported Astra selectors #then the Astra-only prompt gate recognizes their model", () => {
    for (const model of [
      "gpt-6-astra",
      "gpt-6-astra-fast",
      "openai/gpt-6-astra",
      "chatgpt-subscription/gpt-6-astra-fast",
      "github-copilot/gpt-6-astra",
      "opencode/gpt-6-astra",
      "vercel/openai/gpt-6-astra-fast",
      "openrouter/openai/gpt-6-astra",
      " GPT-6-Astra ",
      "gpt-6-astra:high",
      "gpt-6-astra-fast:max",
      "gpt-6.2-astra-ultrafast",
      "chatgpt-subscription/gpt-6.2-astra-ultrafast:xhigh",
      "chatgpt-subscription/gpt-6-astra (high)",
      "openai/gpt-6-astra-fast xhigh",
      "vercel/openai/gpt-6-astra: auto",
    ]) {
      expect(isGpt6AstraModel(model)).toBe(true)
    }
  })

  test("#given other or unknown selectors #then the Astra-only prompt gate stays closed", () => {
    for (const model of [
      undefined,
      "",
      "unknown",
      "openai/gpt-6-sol",
      "openai/gpt-6-sol-fast:high",
      "chatgpt-subscription/gpt-6.1-sol",
      "gpt-6.1-sol-fast (high)",
      "gpt-6-luna",
      "gpt-6-luna-fast",
      "gpt-5.6-sol",
      "anthropic/claude-fable-5",
      "gpt-6-astra/claude-opus-5-5",
      "custom-gpt-6-astra",
      "gpt-6-astra-preview",
      "gpt-6-astra-fastest",
      "gpt-6-astra:unrecognized",
      "gpt-6-astra (unrecognized)",
      "gpt-6-astra unrelated",
    ]) {
      expect(isGpt6AstraModel(model)).toBe(false)
    }
  })

  test("#given GPT model ids #then detects GPT family only", () => {
    expect(isGptModel("openai/gpt-5.5")).toBe(true)
    expect(isGptModel("github-copilot/gpt-4o")).toBe(true)
    expect(isGptModel("openai/o3-mini")).toBe(false)
    expect(isGptModel("anthropic/claude-opus-4-7")).toBe(false)
  })

  test("#given Gemini model ids #then detects Gemini family only", () => {
    expect(isGeminiModel("google/gemini-3.1-pro")).toBe(true)
    expect(isGeminiModel("google-vertex/gemini-3-flash")).toBe(true)
    expect(isGeminiModel("github-copilot/gemini-3.1-pro")).toBe(true)
    expect(isGeminiModel("openai/gpt-5.5")).toBe(false)
  })

  test("#given Kimi K2 model ids #then detects Kimi K2 family only", () => {
    expect(isKimiK2Model("moonshotai/kimi-k2.6")).toBe(true)
    expect(isKimiK2Model("opencode/k2p5")).toBe(true)
    expect(isKimiK2Model("opencode/k2-p6")).toBe(true)
    expect(isKimiK2Model("anthropic/claude-opus-4-7")).toBe(false)
  })

  test("#given Kimi K2.7 model ids #then detects K2.7 only, not K2.6", () => {
    expect(isKimiK27Model("opencode-go/kimi-k2.7")).toBe(true)
    expect(isKimiK27Model("moonshotai/kimi-k2-7")).toBe(true)
    expect(isKimiK27Model("kimi-for-coding/k2p7")).toBe(true)
    expect(isKimiK27Model("opencode/k2-p7")).toBe(true)
    expect(isKimiK27Model("opencode-go/kimi-k2.6")).toBe(false)
    expect(isKimiK27Model("kimi-for-coding/k2p6")).toBe(false)
    expect(isKimiK27Model("kimi-for-coding/k2p5")).toBe(false)
    expect(isKimiK27Model("anthropic/claude-opus-4-7")).toBe(false)
    expect(isKimiK2Model("opencode-go/kimi-k2.7")).toBe(true)
  })

  test("#given Kimi K2.8 model ids #then detects K2.8 and the Kimi Code rolling ids by version", () => {
    expect(isKimiK28Model("moonshotai/kimi-k2.8")).toBe(true)
    expect(isKimiK28Model("opencode-go/kimi-k2-8")).toBe(true)
    expect(isKimiK28Model("kimi-for-coding/k2p8")).toBe(true)
    expect(isKimiK28Model("kimi-for-coding/kimi-for-coding")).toBe(true)
    expect(isKimiK28Model("kimi-for-coding/kimi-for-coding-highspeed")).toBe(false)
    expect(isKimiK28Model("opencode-go/kimi-k2.7")).toBe(false)
    expect(isKimiK28Model("anthropic/claude-opus-4-7")).toBe(false)
    expect(isKimiK27Model("kimi-for-coding/kimi-for-coding-highspeed")).toBe(true)
    expect(isKimiK27Model("kimi-for-coding/kimi-for-coding")).toBe(false)
  })

  test("#given the Kimi K2 coding family #then K2.7 and K2.8 share it and K2.6 stays out", () => {
    expect(isKimiK2CodeModel("opencode-go/kimi-k2.7")).toBe(true)
    expect(isKimiK2CodeModel("kimi-for-coding/k2p7")).toBe(true)
    expect(isKimiK2CodeModel("moonshotai/kimi-k2.8")).toBe(true)
    expect(isKimiK2CodeModel("kimi-for-coding/kimi-for-coding")).toBe(true)
    expect(isKimiK2CodeModel("kimi-for-coding/kimi-for-coding-highspeed")).toBe(true)
    expect(isKimiK2CodeModel("moonshotai/kimi-k2.6")).toBe(false)
    expect(isKimiK2CodeModel("opencode-go/kimi-k3")).toBe(false)
    expect(isKimiK2CodeModel("anthropic/claude-opus-4-7")).toBe(false)
  })

  test("#given Kimi K3 model ids #then detects K3 only, not K2.x", () => {
    expect(isKimiK3Model("opencode-go/kimi-k3")).toBe(true)
    expect(isKimiK3Model("moonshotai/kimi-k3-202607")).toBe(true)
    expect(isKimiK3Model("kimi-for-coding/k3p1")).toBe(true)
    expect(isKimiK3Model("kimi-coding/k3.1-pro")).toBe(true)
    expect(isKimiK3Model("opencode/k3")).toBe(true)
    expect(isKimiK3Model("kimi-for-coding/k3-256k")).toBe(true)
    expect(isKimiK3Model("k3-256k")).toBe(true)
    expect(isKimiK3Model("KIMI-FOR-CODING/K3-256K")).toBe(true)
    for (const model of ["not-k3-256k", "somek3-256k", "k3-256kb", "k3-context-256k", "gpt-k3-256k", "k2-256k"]) {
      expect(isKimiK3Model(model)).toBe(false)
    }
    expect(isKimiK3Model("opencode-go/kimi-k2.7")).toBe(false)
    expect(isKimiK3Model("kimi-for-coding/k2p7")).toBe(false)
    expect(isKimiK3Model("kimi-for-coding/k2p5")).toBe(false)
    expect(isKimiK3Model("anthropic/claude-opus-4-7")).toBe(false)
  })

  test("#given Kimi K3.1 model ids #then detects K3.1 and leaves K3 alone", () => {
    for (const id of [
      "kimi-coding/k3.1-pro",
      "kimi-for-coding/k3.1-pro-highspeed",
      "moonshotai/kimi-k3.1-pro",
      "openrouter/moonshotai/kimi-k3.1-pro-highspeed",
      "venice/kimi-k3-1-pro",
      "kimi-for-coding/k3p1",
      "Kimi K3.1 Pro",
    ]) {
      expect({ id, k31: isKimiK31Model(id) }).toEqual({ id, k31: true })
    }
    for (const id of [
      "opencode-go/kimi-k3",
      "kimi-coding/k3",
      "kimi-coding/k3-256k",
      "moonshotai/kimi-k3-202607",
      "moonshotai/kimi-k3-128k",
      "opencode-go/kimi-k2.7",
    ]) {
      expect({ id, k31: isKimiK31Model(id) }).toEqual({ id, k31: false })
    }
  })

  test("#given Devin selectors #then only an explicit devin SWE-2 id outside the served lanes is unserved", () => {
    expect(DEVIN_SWE2_SERVED_LANES).toEqual(["swe-2-medium", "swe-2-high", "swe-2-max"])
    for (const served of [
      "devin/swe-2-medium",
      "devin/swe-2-high",
      "devin/swe-2-max",
      "Devin/SWE-2-High",
      "devin/swe-2-high:max",
      "devin/swe-2-medium (high)",
    ]) {
      expect(isUnservedDevinSWE2Selector(served)).toBe(false)
    }
    for (const unserved of [
      "devin/swe-2",
      "devin/swe-2-low",
      "devin/swe-2-high-lite",
      "devin/swe-2.0",
      "devin/swe-2-low:high",
    ]) {
      expect(isUnservedDevinSWE2Selector(unserved)).toBe(true)
    }
    for (const other of ["swe-2-low", "gateway/swe-2-low", "devin/swe-1-6", "devin/swe-20", "devin/adaptive"]) {
      expect(isUnservedDevinSWE2Selector(other)).toBe(false)
    }
  })

  test("#given Devin SWE-2 model ids #then detects SWE-2 effort lanes only", () => {
    expect(isSWE2Model("devin/swe-2-low")).toBe(true)
    expect(isSWE2Model("devin/swe-2-medium")).toBe(true)
    expect(isSWE2Model("opencodex-chat/devin/swe-2-high")).toBe(true)
    expect(isSWE2Model("ocx-devin-swe-2")).toBe(true)
    expect(isSWE2Model("opencodex/ocx-devin-swe-2-high")).toBe(true)
    expect(isSWE2Model("opencodex/OCX-DEVIN-SWE-2-MAX")).toBe(true)
    expect(isSWE2Model("ocx-devin-swe-20")).toBe(false)
    expect(isSWE2Model("ocx-devin-swe-1-7")).toBe(false)
    expect(isSWE2Model("other-swe-2-high")).toBe(false)
    expect(isSWE2Model("devin/swe-2-high")).toBe(true)
    expect(isSWE2Model("devin/swe-2-max")).toBe(true)
    expect(isSWE2Model("swe-2")).toBe(true)
    expect(isSWE2Model("devin/swe-1-7")).toBe(false)
    expect(isSWE2Model("devin/swe-20")).toBe(false)
  })

  test("#given GLM model ids #then detects GLM family only", () => {
    expect(isGlmModel("z-ai/glm-5.1")).toBe(true)
    expect(isGlmModel("opencode/glm-4.6v")).toBe(true)
    expect(isGlmModel("google/gemini-3.1-pro")).toBe(false)
  })

  test("#given Claude Opus 4.6 model ids #then detects Opus 4.6 only", () => {
    expect(isClaudeOpus46Model("anthropic/claude-opus-4-6")).toBe(true)
    expect(isClaudeOpus46Model("anthropic/claude-opus-4.6")).toBe(true)
    expect(isClaudeOpus46Model("claude-opus-4-6")).toBe(true)
    expect(isClaudeOpus46Model("anthropic/claude-opus-4-7")).toBe(false)
    expect(isClaudeOpus46Model("anthropic/claude-sonnet-4-6")).toBe(false)
  })

  test("#given Claude Opus 4.7 model ids #then detects Opus 4.7 only", () => {
    expect(isClaudeOpus47Model("anthropic/claude-opus-4-7")).toBe(true)
    expect(isClaudeOpus47Model("anthropic/claude-opus-4.7")).toBe(true)
    expect(isClaudeOpus47Model("anthropic/claude-sonnet-4-6")).toBe(false)
  })

  test("#given Claude Opus 4.8 model ids #then detects Opus 4.8 only", () => {
    expect(isClaudeOpus48Model("anthropic/claude-opus-4-8")).toBe(true)
    expect(isClaudeOpus48Model("anthropic/claude-opus-4.8")).toBe(true)
    expect(isClaudeOpus48Model("anthropic/claude-opus-4-7")).toBe(false)
    expect(isClaudeOpus48Model("anthropic/claude-fable-5")).toBe(false)
  })

  test("#given Claude Opus 5 model ids #then detects Opus 5 only", () => {
    expect(isClaudeOpus5Model("anthropic/claude-opus-5")).toBe(true)
    expect(isClaudeOpus5Model("anthropic/claude-opus-5-0")).toBe(true)
    expect(isClaudeOpus5Model("anthropic/claude-opus-5.0")).toBe(true)
    expect(isClaudeOpus5Model("anthropic/claude-opus-5[1m]")).toBe(true)
    expect(isClaudeOpus5Model("claude-opus-5")).toBe(true)
    expect(isClaudeOpus5Model("anthropic/claude-opus-4-8")).toBe(false)
    expect(isClaudeOpus5Model("anthropic/claude-fable-5")).toBe(false)
    expect(isClaudeOpus5Model("anthropic/claude-sonnet-4-6")).toBe(false)
  })

  test("#given Claude Fable 5 model ids #then detects Fable 5 only", () => {
    expect(isClaudeFable5Model("anthropic/claude-fable-5")).toBe(true)
    expect(isClaudeFable5Model("anthropic/claude-fable-5[1m]")).toBe(true)
    expect(isClaudeFable5Model("claude-fable-5")).toBe(true)
    expect(isClaudeFable5Model("anthropic/claude-opus-4-8")).toBe(false)
    expect(isClaudeFable5Model("anthropic/claude-sonnet-4-6")).toBe(false)
  })

  test("#given Claude Opus 4.7+ model ids #then detects 4.7 and later only", () => {
    expect(isClaudeOpus47OrLaterModel("anthropic/claude-opus-4-7")).toBe(true)
    expect(isClaudeOpus47OrLaterModel("anthropic/claude-opus-4-8")).toBe(true)
    expect(isClaudeOpus47OrLaterModel("anthropic/claude-opus-4.8")).toBe(true)
    expect(isClaudeOpus47OrLaterModel("anthropic/claude-opus-5-0")).toBe(true)
    expect(isClaudeOpus47OrLaterModel("anthropic/claude-opus-5")).toBe(true)
    expect(isClaudeOpus47OrLaterModel("anthropic/claude-opus-4")).toBe(false)
    expect(isClaudeOpus47OrLaterModel("claude-opus-4-7")).toBe(true)
    expect(isClaudeOpus47OrLaterModel("anthropic/claude-fable-5")).toBe(true)
    expect(isClaudeOpus47OrLaterModel("anthropic/claude-fable-5[1m]")).toBe(true)
    expect(isClaudeOpus47OrLaterModel("anthropic/claude-opus-4-6")).toBe(false)
    expect(isClaudeOpus47OrLaterModel("anthropic/claude-sonnet-4-6")).toBe(false)
    expect(isClaudeOpus47OrLaterModel("openai/gpt-5.5")).toBe(false)
  })

  test("#given Claude Fable/Mythos model ids #then detects fable and mythos families", () => {
    expect(isClaudeFableOrMythosModel("anthropic/claude-fable-5")).toBe(true)
    expect(isClaudeFableOrMythosModel("claude-fable-5")).toBe(true)
    expect(isClaudeFableOrMythosModel("anthropic.claude-fable-5")).toBe(true)
    expect(isClaudeFableOrMythosModel("anthropic/claude-mythos-5")).toBe(true)
    expect(isClaudeFableOrMythosModel("anthropic/claude-mythos-preview")).toBe(true)
    expect(isClaudeFableOrMythosModel("anthropic/claude-opus-4-8")).toBe(false)
    expect(isClaudeFableOrMythosModel("anthropic/claude-sonnet-4-6")).toBe(false)
    expect(isClaudeFableOrMythosModel("openai/gpt-5.5")).toBe(false)
  })

  test("#given Grok 4.5 model ids #then detects Grok 4.5 only", () => {
    expect(isGrok45Model("xai/grok-4.5")).toBe(true)
    expect(isGrok45Model("x-ai/grok-4.5")).toBe(true)
    expect(isGrok45Model("grok-4-5")).toBe(true)
    expect(isGrok45Model("openrouter/grok-4.5-fast")).toBe(true)
    expect(isGrok45Model("xai/grok-4.6")).toBe(false)
    expect(isGrok45Model("xai/grok-4")).toBe(false)
    expect(isGrok45Model("x-ai/grok-4.20")).toBe(false)
    expect(isGrok45Model("xai/grok-4-1-fast-reasoning")).toBe(false)
    expect(isGrok45Model("x-ai/grok-code-fast-1")).toBe(false)
  })

  test("#given Grok 4.6 model ids #then detects Grok 4.6 only", () => {
    expect(isGrok46Model("xai/grok-4.6")).toBe(true)
    expect(isGrok46Model("x-ai/grok-4.6")).toBe(true)
    expect(isGrok46Model("grok-4-6")).toBe(true)
    expect(isGrok46Model("openrouter/grok-4.6-fast")).toBe(true)
    expect(isGrok46Model("xai/grok-4.5")).toBe(false)
    expect(isGrok46Model("xai/grok-4")).toBe(false)
    expect(isGrok46Model("x-ai/grok-4.20")).toBe(false)
    expect(isGrok46Model("xai/grok-4-1-fast-reasoning")).toBe(false)
    expect(isGrok46Model("x-ai/grok-code-fast-1")).toBe(false)
  })

  test("#given MiniMax model ids #then detects MiniMax family only", () => {
    expect(isMiniMaxModel("opencode/minimax-m2.7")).toBe(true)
    expect(isMiniMaxModel("minimax-m2.7-highspeed")).toBe(true)
    expect(isMiniMaxModel("moonshotai/kimi-k2.6")).toBe(false)
  })
})
