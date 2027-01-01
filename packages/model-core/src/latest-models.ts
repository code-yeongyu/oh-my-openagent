/**
 * The current member of each model family (#10141). Every default, rung, alias, gate and migration
 * target meaning "the newest model of this family" reads it from here, so a bump is one edit;
 * `script/latest-model-ids-audit.test.ts` rejects a literal copy elsewhere. Deliberate older rungs
 * (`claude-opus-4-6`, the Opus 5.5 rungs behind Opus 5.6, `gpt-5.6-sol`, `claude-fable-5-1`, the GPT-6 / GPT-6.1 Sol rungs behind GPT-6.2 Sol, and the GPT-6.2 Astra rungs behind GPT-6.3 Astra) stay literal. No imports: consumers outside the barrel use the
 * `@oh-my-opencode/model-core/latest-models` subpath. Not covered: the Codex edition pins its own Astra
 * id (`CODEX_ASTRA_MODEL` in `omo-codex/src/install/codex-model-catalog.ts`) beside the data files that
 * spell it (agent TOMLs, `migrate-codex-config/catalog.mjs`, `model-catalog.json`), so a Codex bump edits those.
 * `kimiK3` is the previous Kimi generation, kept for the rungs of providers that do not serve
 * `kimi` yet (OpenCode Zen, Bailian, Firmware, Ollama Cloud, AIHubMix).
 */
export const LATEST_MODEL_BY_FAMILY = {
  claudeOpus: "claude-opus-5-6",
  claudeSonnet: "claude-sonnet-5-5",
  claudeHaiku: "claude-haiku-5-5",
  claudeFable: "claude-fable-5-2",
  gptAstra: "gpt-6.3-astra",
  gptSol: "gpt-6.2-sol",
  gptSolFast: "gpt-6.2-sol-fast",
  gptLunaFast: "gpt-6-luna-fast",
  glm: "glm-5.3",
  glmFlash: "glm-5.3-flash",
  kimi: "kimi-k3.1-pro",
  kimiK3: "kimi-k3",
  geminiPro: "gemini-4-argon",
} as const

export type ModelFamily = keyof typeof LATEST_MODEL_BY_FAMILY

// Pin exact ids only after three sealed passes: all 60 wishes and 18 silent cases immediate,
// at most 2/90 control, 2/72 temporary and 1/30 fact false alerts, at least 27/30 rules
// and 27/30 facts. No changed rules, false admissions, lost ends, duplicate or wish notes.
// A family upgrade or capability alias must never grant permission to store rules.
export const RULE_LEARNERS = Object.freeze(["gpt-6.3-astra", "gpt-6.3-astra-fast", "gpt-6.2-astra", "gpt-6.2-sol"])
