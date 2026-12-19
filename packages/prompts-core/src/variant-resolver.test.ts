import { describe, expect, test } from "bun:test"
import { atlasPromptVariants } from "./atlas-prompts"
import type { PromptSource, VariantTable } from "./types"
import { resolveVariant } from "./variant-resolver"

const promptSource = (baseDir: string): PromptSource => ({ baseDir })

const variants = {
  planner: promptSource("/prompts/planner"),
  gpt: promptSource("/prompts/gpt"),
  gemini: promptSource("/prompts/gemini"),
  kimi: promptSource("/prompts/kimi"),
  glm: promptSource("/prompts/glm"),
  default: promptSource("/prompts/default"),
} satisfies VariantTable

describe("resolveVariant", () => {
  test("#given Claude Opus 4.7 model #then resolves default variant", () => {
    expect(resolveVariant({ modelID: "claude-opus-4-7", variants })).toBe("default")
  })

  test("#given GPT model #then resolves gpt variant", () => {
    expect(resolveVariant({ modelID: "gpt-5-5", variants })).toBe("gpt")
  })

  test("#given Gemini model #then resolves gemini variant", () => {
    expect(resolveVariant({ modelID: "gemini-3-1-pro", variants })).toBe("gemini")
  })

  test("#given Kimi K2 model #then resolves kimi variant", () => {
    expect(resolveVariant({ modelID: "kimi-k2-6", variants })).toBe("kimi")
  })

  test("#given a kimi-k2-7 variant ordered before kimi #then K2.7 wins and K2.6 stays on kimi", () => {
    const orderedVariants = {
      "kimi-k2-7": promptSource("/prompts/kimi-k2-7"),
      kimi: promptSource("/prompts/kimi"),
      default: promptSource("/prompts/default"),
    } satisfies VariantTable

    expect(resolveVariant({ modelID: "kimi-k2.7", variants: orderedVariants })).toBe("kimi-k2-7")
    expect(resolveVariant({ modelID: "kimi-k2-6", variants: orderedVariants })).toBe("kimi")
  })

  test("#given Kimi K2.8 and the Kimi Code rolling ids #then they share the kimi-k2-7 variant", () => {
    const orderedVariants = {
      "kimi-k2-7": promptSource("/prompts/kimi-k2-7"),
      kimi: promptSource("/prompts/kimi"),
      default: promptSource("/prompts/default"),
    } satisfies VariantTable

    expect(resolveVariant({ modelID: "kimi-k2.8", variants: orderedVariants })).toBe("kimi-k2-7")
    expect(resolveVariant({ modelID: "kimi-for-coding/k2p8", variants: orderedVariants })).toBe("kimi-k2-7")
    expect(resolveVariant({ modelID: "kimi-for-coding/kimi-for-coding", variants: orderedVariants })).toBe("kimi-k2-7")
    expect(resolveVariant({ modelID: "kimi-for-coding/kimi-for-coding-highspeed", variants: orderedVariants })).toBe(
      "kimi-k2-7",
    )
  })

  test("#given a kimi-k3 variant ordered before kimi #then K3 wins and K2.x stays on its own variants", () => {
    const orderedVariants = {
      "kimi-k3": promptSource("/prompts/kimi-k3"),
      "kimi-k2-7": promptSource("/prompts/kimi-k2-7"),
      kimi: promptSource("/prompts/kimi"),
      default: promptSource("/prompts/default"),
    } satisfies VariantTable

    expect(resolveVariant({ modelID: "kimi-k3", variants: orderedVariants })).toBe("kimi-k3")
    expect(resolveVariant({ modelID: "kimi-for-coding/k3-256k", variants: orderedVariants })).toBe("kimi-k3")
    expect(resolveVariant({ modelID: "kimi-k2.7", variants: orderedVariants })).toBe("kimi-k2-7")
    expect(resolveVariant({ modelID: "kimi-k2-6", variants: orderedVariants })).toBe("kimi")
  })

  test("#given a kimi-k3-1 variant ordered before kimi-k3 #then K3.1 wins and K3 keeps its own", () => {
    const orderedVariants = {
      "kimi-k3-1": promptSource("/prompts/kimi-k3-1"),
      "kimi-k3": promptSource("/prompts/kimi-k3"),
      default: promptSource("/prompts/default"),
    } satisfies VariantTable

    expect(resolveVariant({ modelID: "kimi-coding/k3.1-pro", variants: orderedVariants })).toBe("kimi-k3-1")
    expect(resolveVariant({ modelID: "kimi-for-coding/k3p1", variants: orderedVariants })).toBe("kimi-k3-1")
    expect(resolveVariant({ modelID: "kimi-k3", variants: orderedVariants })).toBe("kimi-k3")
  })

  test("#given Atlas Kimi K3.1 #then it loads its own prompt file, not the K3 one", () => {
    expect(atlasPromptVariants["kimi-k3-1"].filePath).toBe("packages/prompts-core/prompts/atlas/kimi-k3-1.md")
  })

  test("#given a Devin SWE-2 model #then resolves the SWE-2 variant", () => {
    const orderedVariants = {
      "swe-2": promptSource("/prompts/swe-2"),
      "kimi-k3": promptSource("/prompts/kimi-k3"),
      kimi: promptSource("/prompts/kimi"),
      default: promptSource("/prompts/default"),
    } satisfies VariantTable

    expect(resolveVariant({ modelID: "devin/swe-2-high", variants: orderedVariants })).toBe("swe-2")
    expect(resolveVariant({ modelID: "opencodex/ocx-devin-swe-2", variants: orderedVariants })).toBe("swe-2")
    expect(resolveVariant({ modelID: "ocx-devin-swe-2-medium", variants: orderedVariants })).toBe("swe-2")
    expect(resolveVariant({ modelID: "ocx-devin-swe-20", variants: orderedVariants })).toBe("default")
    expect(resolveVariant({ modelID: "devin/swe-1-7", variants: orderedVariants })).toBe("default")
  })

  test("#given Atlas SWE-2 #then uses the exact Kimi K3 system prompt", () => {
    expect(atlasPromptVariants["swe-2"]).toEqual(atlasPromptVariants["kimi-k3"])
  })

  test("#given GLM model #then resolves glm variant", () => {
    expect(resolveVariant({ modelID: "glm-5-1", variants })).toBe("glm")
  })

  test("#given Prometheus agent #then planner overrides model variant", () => {
    expect(resolveVariant({ agentName: "prometheus", modelID: "gpt-5-5", variants })).toBe("planner")
  })

  test("#given unknown model #then falls back to default variant", () => {
    expect(resolveVariant({ modelID: "claude-haiku-4-5", variants })).toBe("default")
  })

  test("#given empty variants table #then throws TypeError", () => {
    expect(() => resolveVariant({ modelID: "gpt-5-5", variants: {} })).toThrow(TypeError)
  })
})
