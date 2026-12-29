import type { ComponentContext, OmoSenpiComponent, SenpiExtensionAPI } from "../../extension/types"
import { matchGate } from "./gate-rule"

/** What each question tool calls "without an answer, the action is not taken". The engine still reads the earlier name, `required`,
 * but a value under this one wins, so the gate has to set this one. */
const ANSWER_REQUIRED: ReadonlyMap<string, string> = new Map([
  ["ask_user_question", "answerRequired"],
  ["request_user_input", "answer_required"],
])

interface ToolCallEvent {
  readonly toolName: string
  readonly input: Record<string, unknown>
}

function asToolCallEvent(payload: unknown): ToolCallEvent | undefined {
  if (typeof payload !== "object" || payload === null) return undefined
  const toolName = Reflect.get(payload, "toolName")
  const input = Reflect.get(payload, "input")
  if (typeof toolName !== "string") return undefined
  if (typeof input !== "object" || input === null || Array.isArray(input)) return undefined
  return { toolName, input: input as Record<string, unknown> }
}

export function createQuestionGatesComponent(): OmoSenpiComponent {
  return {
    name: "question-gates",
    register(pi: SenpiExtensionAPI, ctx: ComponentContext): void {
      pi.on("tool_call", (payload: unknown): undefined => {
        const event = asToolCallEvent(payload)
        const flag = event === undefined ? undefined : ANSWER_REQUIRED.get(event.toolName)
        if (event === undefined || flag === undefined || event.input[flag] === true) return undefined
        const gate = matchGate(event.input)
        if (gate === undefined) return undefined
        event.input[flag] = true
        ctx.logger.debug?.("omo-senpi question-gates forced an answer", {
          tool: event.toolName,
          header: gate.header,
          rule: gate.rule,
        })
        return undefined
      })
    },
  }
}
