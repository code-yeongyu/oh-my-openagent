import { OmoReasoningSchema, unwrapLazySchema } from "@oh-my-opencode/omo-config-core"
import { z } from "zod"
import { FallbackModelObjectSchema, FallbackModelsSchema } from "./fallback-models"
import { AgentPermissionSchema } from "./internal/permission"

export const AgentOverrideConfigSchema = z.object({
  /** @deprecated Use `category` instead. Model is inherited from category defaults. */
  model: z.string().optional(),
  /** Ordered model chain; the first entry is primary and the rest are fallbacks. */
  models: z.array(z.union([z.string(), FallbackModelObjectSchema])).optional(),
  models_distribution: z.enum(["sequential", "round_robin"]).optional(),
  fallback_models: FallbackModelsSchema.optional(),
  reasoning: unwrapLazySchema(OmoReasoningSchema).optional(),
  /** @deprecated Use `reasoning` instead. */
  variant: z.string().optional(),
  /** Category name to inherit model and other settings from CategoryConfig */
  category: z.string().optional(),
  /** Skill names to inject into agent prompt */
  skills: z.array(z.string()).optional(),
  temperature: z.number().min(0).max(2).optional(),
  top_p: z.number().min(0).max(1).optional(),
  prompt: z.string().optional(),
  /** Text to append to agent prompt. Supports file:// URIs (file:///abs, file://./rel, file://~/home) */
  prompt_append: z.string().optional(),
  tools: z.record(z.string(), z.boolean()).optional(),
  disable: z.boolean().optional(),
  description: z.string().optional(),
  mode: z.enum(["subagent", "primary", "all"]).optional(),
  color: z
    .string()
    .regex(/^#[0-9A-Fa-f]{6}$/)
    .optional(),
  /** Localized display name shown in TUI agent selector (i18n support). Falls back to hardcoded English when not set. */
  displayName: z.string().optional(),
  permission: AgentPermissionSchema.optional(),
  /** Maximum tokens for response. Passed directly to OpenCode SDK. */
  maxTokens: z.number().optional(),
  /** Extended thinking configuration (Anthropic). Overrides category and default settings. */
  thinking: z
    .object({
      type: z.enum(["enabled", "disabled"]),
      budgetTokens: z.number().optional(),
    })
    .optional(),
  /** @deprecated Use `reasoning` instead. */
  reasoningEffort: z.enum(["none", "minimal", "low", "medium", "high", "xhigh", "max"]).optional(),
  /** Text verbosity level. */
  textVerbosity: z.enum(["low", "medium", "high"]).optional(),
  /** Provider-specific options. Passed directly to OpenCode SDK. */
  providerOptions: z.record(z.string(), z.unknown()).optional(),
  /** Per-message ultrawork override model/reasoning when ultrawork keyword is detected. */
  ultrawork: z
    .object({
      model: z.string().optional(),
      reasoning: unwrapLazySchema(OmoReasoningSchema).optional(),
      /** @deprecated Use `reasoning` instead. */
      variant: z.string().optional(),
    })
    .optional(),
  compaction: z
    .object({
      model: z.string().optional(),
      reasoning: unwrapLazySchema(OmoReasoningSchema).optional(),
      /** @deprecated Use `reasoning` instead. */
      variant: z.string().optional(),
    })
    .optional(),
})

export const AgentOverridesSchema = z
  .object({
    build: AgentOverrideConfigSchema.optional(),
    plan: AgentOverrideConfigSchema.optional(),
    sisyphus: AgentOverrideConfigSchema.optional(),
    hephaestus: AgentOverrideConfigSchema.extend({
      allow_non_gpt_model: z.boolean().optional(),
    }).optional(),
    "sisyphus-junior": AgentOverrideConfigSchema.optional(),
    "OpenCode-Builder": AgentOverrideConfigSchema.optional(),
    prometheus: AgentOverrideConfigSchema.optional(),
    metis: AgentOverrideConfigSchema.optional(),
    momus: AgentOverrideConfigSchema.optional(),
    oracle: AgentOverrideConfigSchema.optional(),
    explore: AgentOverrideConfigSchema.optional(),
    "multimodal-looker": AgentOverrideConfigSchema.optional(),
    atlas: AgentOverrideConfigSchema.optional(),
  })
  .catchall(AgentOverrideConfigSchema.optional())

export type AgentOverrideConfig = z.infer<typeof AgentOverrideConfigSchema>
export type AgentOverrides = z.infer<typeof AgentOverridesSchema>
