import { isGpt5_5Model, isGpt5_6Model, isGpt6Model } from "../../agents/types"
import type { BuiltinCategoryDefinition } from "./builtin-category-definition"
import { LATEST_MODEL_BY_FAMILY } from "@oh-my-opencode/model-core/latest-models"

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

function isGptDeepLaneModel(model: string | undefined): boolean {
  return model !== undefined && (isGpt6Model(model) || isGpt5_5Model(model) || isGpt5_6Model(model))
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

// Deep requires an exact model match (#14155).
const GPT_ASTRA_GATE_MODELS = [LATEST_MODEL_BY_FAMILY.gptAstra] as const

export const OPENAI_CATEGORIES: BuiltinCategoryDefinition[] = [
  {
    name: "deep",
    config: { model: `openai/${LATEST_MODEL_BY_FAMILY.gptAstra}`, variant: "medium" },
    description:
      "Deep lane for one goal and one deliverable that needs its mechanism traced before it changes. Multiple goals fan out as parallel calls.",
    callerGuidance: DEEP_CATEGORY_CALLER_GUIDANCE,
    promptAppend: DEEP_CATEGORY_PROMPT_APPEND,
    resolvePromptAppend: resolveDeepCategoryPromptAppend,
    requiresModel: GPT_ASTRA_GATE_MODELS,
  },
  {
    name: "quick",
    config: { model: `openai/${LATEST_MODEL_BY_FAMILY.gptLunaFast}`, variant: "low" },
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
]
