import type { BuiltinCategoryDefinition } from "./types"
import { LATEST_MODEL_BY_FAMILY } from "@oh-my-opencode/model-core/latest-models"

// Ported from packages/omo-opencode/src/tools/delegate-task/openai-categories.ts.
//
// GPT-6 Astra variants (2026-09-05). The category append is joined onto the child's user prompt
// after the orchestrator's brief, on top of senpi's full gpt-6-astra core preset, so each Astra
// variant carries only what the category changes: why the orchestrator chose it, what a finished
// result looks like, and the harness facts a child cannot derive (a question ends its turn and
// returns the task unfinished). Initiative,
// instruction precedence, eval-first orchestration, async work, verification tiers, scope, and
// writing style stay with the preset and are not restated here. Written against the GPT-6 Astra
// guide (developers.openai.com/api/docs/guides/latest-model?model=gpt-6-astra): outcome-first with
// success criteria, prioritization in place of brevity, no stock phrases, no contrastive framing
// the model would mirror, and explicit delegation and stop points because Astra asks more, delegates
// less, and over-verifies small changes.
//
// deep (#16620). The 2026-09 deep-low / deep-high split is folded back into one lane on the latest
// Astra at medium; the old names load as `deep` (omo-config-core legacy-category-names.ts). The GPT
// append keeps the outcome, success criteria and stop rule, without an escalation contract or a
// subagent fan-out instruction. unspecified-low's selection gate names the default lane (#10114).
export const DEEP_CATEGORY_PROMPT_APPEND_GPT = `<Category_Context name="deep">
The orchestrator routed this task here because it is one goal with one deliverable that needs the mechanism understood before it changes. Read until you can explain the code you are about to change, including its callers, then act.

Success means:
- every step or phase the goal lists is delivered in this turn as one task; a plan awaiting approval, a simplified version, or a proof of concept is unfinished work;
- the change removes the cause you traced, at least two levels above the symptom, with the diff as small as that fix allows;
- the final message reports the change, the evidence that it works, and each assumption you decided from context, because a question ends your turn and returns the task unfinished.

Stop the moment the success criteria hold; work past them is a defect. Stop early only for a blocker you cannot route around: a missing secret, a decision only the user can make, or three materially different attempts that all failed.
</Category_Context>`

export const UNSPECIFIED_HIGH_CATEGORY_PROMPT_APPEND_GPT_6_ASTRA = `<Category_Context name="unspecified-high">
The orchestrator routed this task here because it spans systems or modules and fits no specialist category, so breadth of consideration is what this category buys. Before committing to an approach, survey the whole surface the change touches: every caller and consumer of what you will modify, sibling modules that implement the same pattern, the tests, docs, schemas, config, scripts, and CI that encode the current behavior, and the history of the area (git log and blame) for the reasons it is shaped this way. Fan out explore and librarian subagents in parallel when that surface is wider than one read wave covers.

Weigh at least two ways to do it against what you found, choose one, and say in the final message why it won. Then deliver it across every surface you identified, so behavior stays consistent everywhere the change is observable and no caller, test, doc, schema, or config still describes the old state. A question ends your turn and hands the task back unfinished, so decide from context, record each assumption in the final message, and finish.
</Category_Context>`

export const DEEP_CATEGORY_PROMPT_APPEND = `<Category_Context name="deep">
You are working on a GOAL-ORIENTED AUTONOMOUS task: one goal, one deliverable.

Before any change, read the files involved and trace their dependencies until you can explain the mechanism you are about to modify. The goal is already defined: do not ask clarifying questions; make reasonable assumptions, record them in the final message, and proceed.

When the goal lists numbered steps or phases, execute all of them in this turn as one atomic task. Genuinely independent tasks bundled into one goal: flag them and do only the one the goal centers on.

Prefer the fix that removes the cause over the patch that hides the symptom. Report completion with the changes made and the evidence they work.
</Category_Context>`

function modelNameOf(model: string): string {
  const modelName = model.includes("/") ? (model.split("/").pop() ?? model) : model
  return modelName.toLowerCase()
}

function isGpt5_5Or5_6Model(model: string): boolean {
  const normalized = modelNameOf(model)
  return (
    normalized.includes("gpt-5.5") ||
    normalized.includes("gpt-5-5") ||
    normalized.includes("gpt-5.6") ||
    normalized.includes("gpt-5-6")
  )
}

// Matches the GPT-6 family (gpt-6-astra, gpt-6-astra-fast, gateway-prefixed ids) by the last path
// segment, mirroring isGpt6Model in packages/omo-opencode/src/agents/types.ts.
export function isGpt6Model(model: string): boolean {
  return modelNameOf(model).includes("gpt-6")
}

// The deep lane ships a GPT rung only, so the outcome-first GPT append covers every
// model the builtin chains can select; the generic append is reached through a user model override.
function isGptDeepLaneModel(model: string | undefined): boolean {
  return model !== undefined && (isGpt6Model(model) || isGpt5_5Or5_6Model(model))
}

export function resolveDeepCategoryPromptAppend(model: string | undefined): string {
  return isGptDeepLaneModel(model) ? DEEP_CATEGORY_PROMPT_APPEND_GPT : DEEP_CATEGORY_PROMPT_APPEND
}

export function resolveUnspecifiedHighCategoryPromptAppend(model: string | undefined): string {
  if (model && isGpt6Model(model)) {
    return UNSPECIFIED_HIGH_CATEGORY_PROMPT_APPEND_GPT_6_ASTRA
  }
  return UNSPECIFIED_HIGH_CATEGORY_PROMPT_APPEND
}

const QUICK_CATEGORY_PROMPT_APPEND = `<Category_Context>
You are working on SMALL / QUICK tasks.

Efficient execution mindset:
- Fast, focused, minimal overhead
- Get to the point immediately
- No over-engineering
- Simple solutions for simple problems

Approach:
- Minimal viable implementation
- Skip unnecessary abstractions
- Direct and concise
</Category_Context>`

const QUICK_CATEGORY_CALLER_GUIDANCE = `<Caller_Warning>Small/fast model: before delegating, write an explicit prompt with numbered must-do steps, forbidden deviations, and concrete success criteria.</Caller_Warning>`

const UNSPECIFIED_LOW_CATEGORY_PROMPT_APPEND = `<Category_Context>
You are working on tasks that don't fit specific categories but require moderate effort.
</Category_Context>`

const UNSPECIFIED_LOW_CATEGORY_CALLER_GUIDANCE = `<Selection_Gate>The default lane: when unsure which category fits, choose unspecified-low. Route to a specialist category only when the task clearly matches it, and to unspecified-high when the work spans systems or modules.</Selection_Gate>
<Caller_Warning>Provide explicit must-do steps, forbidden scope, and concrete success criteria.</Caller_Warning>`

const UNSPECIFIED_HIGH_CATEGORY_PROMPT_APPEND = `<Category_Context>
You are working on tasks that don't fit specific categories but require substantial effort.
</Category_Context>`

const UNSPECIFIED_HIGH_CATEGORY_CALLER_GUIDANCE = `<Selection_Gate>Use only when no specialist category fits and substantial effort spans systems/modules with broad impact. Use unspecified-low for contained moderate work.</Selection_Gate>`

const DEEP_CATEGORY_CALLER_GUIDANCE = `<Selection_Gate>Route here when the goal is one autonomous change whose mechanism must be understood before it is edited; when unsure, choose unspecified-low instead.</Selection_Gate>`

const GPT_ASTRA_GATE_MODELS = [LATEST_MODEL_BY_FAMILY.gptAstra, "gpt-6.2-astra"] as const

export const OPENAI_CATEGORIES = [
  {
    name: "deep",
    config: { model: `chatgpt-subscription/${LATEST_MODEL_BY_FAMILY.gptAstra}`, variant: "medium" },
    description:
      "Deep lane for one goal and one deliverable that needs its mechanism traced before it changes. Multiple goals fan out as parallel calls.",
    callerGuidance: DEEP_CATEGORY_CALLER_GUIDANCE,
    promptAppend: DEEP_CATEGORY_PROMPT_APPEND,
    resolvePromptAppend: resolveDeepCategoryPromptAppend,
    requiresModel: GPT_ASTRA_GATE_MODELS,
    exactModels: true,
  },
  {
    name: "quick",
    config: { model: `chatgpt-subscription/${LATEST_MODEL_BY_FAMILY.gptLunaFast}`, variant: "low" },
    description: "Trivial tasks - single file changes, typo fixes, simple modifications",
    callerGuidance: QUICK_CATEGORY_CALLER_GUIDANCE,
    promptAppend: QUICK_CATEGORY_PROMPT_APPEND,
  },
  {
    name: "unspecified-low",
    config: { model: `anthropic/${LATEST_MODEL_BY_FAMILY.claudeSonnet}`, variant: "medium" },
    description: "Tasks that don't fit other categories, low effort required",
    callerGuidance: UNSPECIFIED_LOW_CATEGORY_CALLER_GUIDANCE,
    promptAppend: UNSPECIFIED_LOW_CATEGORY_PROMPT_APPEND,
  },
  {
    name: "unspecified-high",
    config: { model: `anthropic/${LATEST_MODEL_BY_FAMILY.claudeOpus}`, variant: "medium" },
    description: "Tasks that don't fit other categories, high effort required",
    callerGuidance: UNSPECIFIED_HIGH_CATEGORY_CALLER_GUIDANCE,
    promptAppend: UNSPECIFIED_HIGH_CATEGORY_PROMPT_APPEND,
    resolvePromptAppend: resolveUnspecifiedHighCategoryPromptAppend,
  },
] satisfies readonly BuiltinCategoryDefinition[]
