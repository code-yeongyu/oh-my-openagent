import { type HelperStep, runSequence, type WaitStep } from "@oh-my-opencode/omo-computer-sdk"

import type { SessionSource } from "./computer-tool.ts"
import { computerActionsParameters } from "./parameters.ts"
import { type ComputerToolResult, failureFromError, failureOf, helperSuccess, sequenceFailure } from "./result.ts"

type Action = Readonly<Record<string, unknown>>
type Step = HelperStep | WaitStep

const num = (action: Action, key: string): number | undefined =>
  typeof action[key] === "number" ? action[key] : undefined

/** One CUA action as engine steps on `target`; `undefined` when a required field is missing. */
function stepsOf(action: Action, target: string): Step[] | undefined {
  const x = num(action, "x")
  const y = num(action, "y")
  const button = typeof action["button"] === "string" ? { button: action["button"] } : {}
  const at = x === undefined || y === undefined ? undefined : { target, x, y }
  const steps = ((): Step[] | undefined => {
    switch (action["action"]) {
      case "screenshot":
        return [{ method: "capture", args: [{ target }] }]
      case "click":
        return at && [{ method: "click", args: [{ ...at, ...button }] }]
      case "double_click":
        return at && [{ method: "click", args: [{ ...at, ...button, count: 2 }] }]
      case "move":
        return at && [{ method: "move", args: [at] }]
      case "drag": {
        const [toX, toY] = [num(action, "to_x"), num(action, "to_y")]
        return at && toX !== undefined && toY !== undefined
          ? [{ method: "drag", args: [{ target, from: { x: at.x, y: at.y }, to: { x: toX, y: toY }, ...button }] }]
          : undefined
      }
      case "scroll":
        return (
          at && [
            { method: "scroll", args: [{ ...at, dx: num(action, "scroll_x") ?? 0, dy: num(action, "scroll_y") ?? 0 }] },
          ]
        )
      case "type":
        return typeof action["text"] === "string"
          ? [{ method: "type", args: [{ target, text: action["text"] }] }]
          : undefined
      case "keypress": {
        const keys = action["keys"]
        return Array.isArray(keys) && keys.length > 0 && keys.every((key) => typeof key === "string")
          ? [{ method: "press", args: [{ target, chord: keys.join("+") }] }]
          : undefined
      }
      case "wait": {
        const ms = num(action, "ms")
        return ms === undefined || ms < 0 ? undefined : [{ wait: ms }]
      }
      default:
        return undefined
    }
  })()
  if (steps === undefined || action["include_screenshot"] !== true) return steps
  return [...steps, { method: "capture", args: [{ target }] }]
}

/** The optional `computer_actions` tool: OpenAI computer-use actions run as data steps over the same session. */
export function createComputerActionsTool(source: SessionSource, target = "desktop") {
  return {
    name: "computer_actions",
    parameters: computerActionsParameters,
    async execute(toolCallId: string, input: Action): Promise<ComputerToolResult> {
      const actions: readonly unknown[] =
        input["action"] === "batch" && Array.isArray(input["actions"]) ? input["actions"] : [input]
      const steps: Step[] = []
      for (const [index, action] of actions.entries()) {
        const mapped =
          typeof action === "object" && action !== null
            ? stepsOf(Object.fromEntries(Object.entries(action)), target)
            : undefined
        if (mapped === undefined)
          return failureOf("invalid_arguments", `action ${index + 1} is missing a required field`, null)
        steps.push(...mapped)
      }
      try {
        const outcome = await runSequence(await source.session(), steps, { callId: toolCallId })
        if (outcome.failure !== null) return sequenceFailure(outcome.failure)
        const last = outcome.results.at(-1)
        return last === undefined
          ? { content: [{ type: "text", text: "done." }], details: { value: null, report: null, auditIds: [] } }
          : helperSuccess(last)
      } catch (error) {
        return failureFromError(error)
      }
    },
  }
}
