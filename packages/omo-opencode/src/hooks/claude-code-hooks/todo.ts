import { join } from "path"
import { getClaudeConfigDir } from "../../shared"

const TODO_DIR = join(getClaudeConfigDir(), "todos")

export function getTodoPath(sessionId: string): string {
  return join(TODO_DIR, `${sessionId}-agent-${sessionId}.json`)
}

export interface OpenCodeTodo {
  content: string
  status: string
  priority: string
  id: string
}
