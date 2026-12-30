export const JS_KERNEL_GUARD_TOOL_NAME = "js_kernel_guard"

const NO_EVAL =
  "This session has no eval tool. Where instructions say tool.<name>(...), call that tool directly by its name. Do not run a skill's cell code another way, such as through bash; if a step needs a cell, say so."

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/**
 * Skills and tool descriptions name eval-only tools as `tool.<name>()` in an eval cell. Senpi offers those tools directly
 * in a session without `eval`, and only there. The kernel guard is one of them, so it marks such a session.
 */
export function appendNoEvalGuidance(payload: unknown): { systemPrompt: string } | undefined {
  if (!isRecord(payload) || payload.type !== "before_agent_start" || !isRecord(payload.systemPromptOptions))
    return undefined
  const { systemPrompt } = payload
  const tools = payload.systemPromptOptions.selectedTools
  if (typeof systemPrompt !== "string" || !Array.isArray(tools)) return undefined
  if (!tools.includes(JS_KERNEL_GUARD_TOOL_NAME) || systemPrompt.includes(NO_EVAL)) return undefined
  return { systemPrompt: `${systemPrompt}\n\n${NO_EVAL}` }
}
