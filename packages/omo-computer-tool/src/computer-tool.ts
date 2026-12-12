import { type ComputerSession, type HelperStep, runChain } from "@oh-my-opencode/omo-computer-sdk"

import { computerParameters } from "./parameters.ts"
import { type ComputerToolResult, failureFromError, failureOf, helperSuccess } from "./result.ts"

/** Where the tool gets its desktop session; the host owns the engine path, settings and lifetime. */
export interface SessionSource {
  session(): Promise<ComputerSession>
  close(): void
}

function chainOf(input: Readonly<Record<string, unknown>>): HelperStep[] | undefined {
  const chain = input["chain"]
  if (!Array.isArray(chain)) return undefined
  const steps: HelperStep[] = []
  for (const step of chain) {
    const method = typeof step === "object" && step !== null ? Reflect.get(step, "method") : undefined
    const args = typeof step === "object" && step !== null ? Reflect.get(step, "args") : undefined
    if (typeof method !== "string" || (args !== undefined && !Array.isArray(args))) return undefined
    steps.push(args === undefined ? { method } : { method, args })
  }
  return steps
}

/** The `computer` tool: `call` runs one helper chain through the step interpreter; there is no `run` action. */
export function createComputerTool(source: SessionSource) {
  return {
    name: "computer",
    parameters: computerParameters,
    async execute(toolCallId: string, input: Readonly<Record<string, unknown>>): Promise<ComputerToolResult> {
      const extra = Object.keys(input).filter((key) => key !== "action" && key !== "chain")
      if (extra.length > 0) return failureOf("invalid_arguments", `unknown field(s): ${extra.join(", ")}`, null)
      switch (input["action"]) {
        case "call": {
          const chain = chainOf(input)
          if (chain === undefined) return failureOf("invalid_arguments", "call needs chain: [{method, args?}]", null)
          try {
            return helperSuccess(await runChain(await source.session(), chain, { callId: toolCallId }))
          } catch (error) {
            return failureFromError(error)
          }
        }
        case "capabilities":
          try {
            return helperSuccess(await (await source.session()).call("capabilities", {}, { callId: toolCallId }))
          } catch (error) {
            return failureFromError(error)
          }
        case "close":
          source.close()
          return {
            content: [{ type: "text", text: "desktop session closed." }],
            details: { value: null, report: null, auditIds: [] },
          }
        default:
          return failureOf("invalid_arguments", "action is one of call, capabilities, close", null)
      }
    },
  }
}
