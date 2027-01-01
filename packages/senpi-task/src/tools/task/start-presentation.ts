import type { StartResult } from "../../manager"

type StartedResult = Extract<StartResult, { kind: "started" }>

export type StartLabels = {
  readonly taskSummary?: string
  readonly description?: string
}

export function backgroundStartText(started: StartedResult, labels: StartLabels): string {
  const queue =
    started.queue_position !== undefined
      ? ` queued at position ${started.queue_position}`
      : started.starting === true
        ? ", the task host is still admitting it; a failed start arrives as its notification"
        : ""
  const label = labels.taskSummary ?? labels.description ?? started.name
  const base =
    label === started.task_id
      ? `Started task ${started.task_id} (${started.status})${queue}. Completion is automatically delivered. End your turn if no independent work remains; otherwise keep working. Use task_send only to steer it.`
      : `Started task ${label} (${started.task_id}, ${started.status})${queue}. Completion is automatically delivered. End your turn if no independent work remains; otherwise keep working. Use task_send only to steer it.`
  return started.status === "pending" || started.starting === true ? `${base} Do not start it again.` : base
}

export function backgroundConversionText(started: StartedResult, labels: StartLabels, budgetSeconds: number): string {
  const prefix = `Foreground wait reached the prompt-cache-safe budget (${budgetSeconds}s) for task ${started.task_id}; the task continues in background. Completion will arrive as a notification; steer with task_send, read with task_output.`
  return `${prefix}\n\n${backgroundStartText(started, labels)}`
}
