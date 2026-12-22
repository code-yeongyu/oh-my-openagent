// Composes computer use as an eval binding for computer-eval-e2e.mjs, with a provider that runs the cell a prompt names.
import { resolveComputerSettings } from "@oh-my-opencode/senpi-desktop-tool/registration"

import { registerComputerEval } from "../../src/components/computer-use/eval-registration"
import { createComputerUseComponent } from "../../src/components/computer-use/index"
import { declaredToolNames, streamMockStep } from "./mock-provider/index"

type Api = Parameters<ReturnType<typeof createComputerUseComponent>["register"]>[0]
interface Message {
  readonly role?: string
  readonly content?: string | readonly { readonly type?: string; readonly text?: string }[]
}

const MARK = "RUN-CELL "
let calls = 0

function text({ content }: Message): string {
  if (typeof content === "string") return content
  return (content ?? []).map((part) => part.text ?? "").join("\n")
}

/** The cell a prompt names on a line of its own. Senpi may put text of its own around it. */
function cellOf(message: Message): string | undefined {
  if (message.role !== "user") return undefined
  return text(message)
    .split("\n")
    .find((line) => line.startsWith(MARK))
    ?.slice(MARK.length)
}

/** The cell of the newest prompt, unless it already ran. Every other request, a summary included, gets prose. */
function nextStep(messages: readonly Message[]) {
  const index = messages.findLastIndex((message) => cellOf(message) !== undefined)
  const cell = messages[index] && cellOf(messages[index])
  const ran = messages.slice(index + 1).some(({ role }) => role === "toolResult")
  if (cell === undefined || ran) return { type: "text", text: "A summary of the work so far." } as const
  return { type: "tool_call", name: "eval", arguments: JSON.parse(cell) } as const
}

export default function register(pi: Api & { registerProvider(id: string, provider: object): void }): void {
  // Its place in --help shows whether this extension loaded before or after Senpi's permission system.
  pi.registerFlag("qa-load-order", { type: "boolean" })
  pi.registerProvider("cell-mock", {
    name: "cell mock",
    baseUrl: "file://cell-mock",
    apiKey: "mock",
    api: "openai-completions",
    models: [
      {
        ...{ id: "cells", name: "Cells", reasoning: false, input: ["text"], contextWindow: 200_000, maxTokens: 4096 },
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      },
    ],
    streamSimple(
      _model: unknown,
      context: { messages?: readonly Message[] },
      options?: Parameters<typeof streamMockStep>[3],
    ) {
      calls += 1
      console.error(`declared-tools ${JSON.stringify(declaredToolNames(context))}`)
      return streamMockStep(nextStep(context.messages ?? []), calls, "cells", options)
    },
  })
  createComputerUseComponent({
    registerEval: registerComputerEval,
    loadSettings: (_cwd, platform) => resolveComputerSettings({ enginePath: process.env.QA_COMPUTER_ENGINE }, platform),
    evalAdmission: async () => ({ release() {} }),
  }).register(pi, {
    logger: { info() {}, warn: console.error, error: console.error },
    config: { getFlag: () => undefined },
  })
}
