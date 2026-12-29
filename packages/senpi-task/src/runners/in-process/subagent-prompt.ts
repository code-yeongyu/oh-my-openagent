export type SubagentPromptInput = {
  readonly taskId: string
  readonly parentSessionId: string
  readonly rootSessionId: string
  readonly depth: number
  readonly agentType?: string
  readonly instructions?: string
  readonly prompt: string
}

// Keep shared identity and instructions ahead of per-run ancestry and task text.
export function buildSubagentPrompt(input: SubagentPromptInput): string {
  const lines = [`You are running as an omo senpi-task child${input.agentType ? ` "${input.agentType}"` : ""}.`]
  if (input.instructions && input.instructions.trim().length > 0) {
    lines.push("", "Instructions:", input.instructions.trim(), "")
  }
  lines.push(
    `Task id: ${input.taskId}.`,
    `Parent session: ${input.parentSessionId}.`,
    `Root session: ${input.rootSessionId}.`,
    `Depth: ${input.depth}.`,
  )
  lines.push("", "Task:", input.prompt)
  return lines.join("\n")
}
