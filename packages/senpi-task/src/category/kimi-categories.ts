import type { BuiltinCategoryDefinition } from "./types"
import { LATEST_MODEL_BY_FAMILY } from "@oh-my-opencode/model-core/latest-models"
import { isGemini4FamilyModel } from "./gemini-models"

// Ported from packages/omo-opencode/src/tools/delegate-task/kimi-categories.ts.
const WRITING_CATEGORY_PROMPT_APPEND = `<Category_Context>
You are working on WRITING / PROSE tasks.

Wordsmith mindset:
- Clear, flowing prose
- Appropriate tone and voice
- Engaging and readable
- Proper structure and organization

Approach:
- Understand the audience
- Draft with care
- Polish for clarity and impact
- Documentation, READMEs, articles, technical writing

ANTI-AI-SLOP RULES (NON-NEGOTIABLE):
- NEVER use em dashes (-) or en dashes (-). Use commas, periods, ellipses, or line breaks instead. Zero tolerance.
- Remove AI-sounding phrases: "delve", "it's important to note", "I'd be happy to", "certainly", "please don't hesitate", "leverage", "utilize", "in order to", "moving forward", "circle back", "at the end of the day", "robust", "streamline", "facilitate"
- Pick plain words. "Use" not "utilize". "Start" not "commence". "Help" not "facilitate".
- Use contractions naturally: "don't" not "do not", "it's" not "it is".
- Vary sentence length. Don't make every sentence the same length.
- NEVER start consecutive sentences with the same word.
- No filler openings: skip "In today's world...", "As we all know...", "It goes without saying..."
- Write like a human, not a corporate template.
</Category_Context>`

export const WRITING_CATEGORY_PROMPT_APPEND_GEMINI_4 = `<Category_Context name="writing">
Technical documentation and clear human prose tailored to the reader's language and audience.

Guidelines:
- Prefer plain, direct wording ("use" over "utilize", "start" over "commence", "help" over "facilitate").
- Avoid formulaic filler openings, corporate buzzwords ("delve", "leverage", "streamline", "robust", "moving forward"), and em/en dashes when punctuation or line breaks read more naturally.
- Vary sentence length naturally and structure sections concisely so readers can scan outcomes quickly.
</Category_Context>`

export function resolveWritingCategoryPromptAppend(model: string | undefined): string {
  return isGemini4FamilyModel(model) ? WRITING_CATEGORY_PROMPT_APPEND_GEMINI_4 : WRITING_CATEGORY_PROMPT_APPEND
}

export const KIMI_CATEGORIES = [
  {
    name: "writing",
    config: { model: `google/${LATEST_MODEL_BY_FAMILY.geminiPro}`, variant: "low" },
    description: "Documentation, prose, technical writing",
    promptAppend: WRITING_CATEGORY_PROMPT_APPEND,
    resolvePromptAppend: resolveWritingCategoryPromptAppend,
  },
] satisfies readonly BuiltinCategoryDefinition[]
