import type { BackgroundTask } from "./types"

export type TaskRun = {
  task: BackgroundTask
  id: string
  sessionId?: string
  status: BackgroundTask["status"]
  currentAttemptID?: string
  startedAt?: Date
}

export const captureTaskRun = (task: BackgroundTask): TaskRun => ({
  task,
  id: task.id,
  sessionId: task.sessionId,
  status: task.status,
  currentAttemptID: task.currentAttemptID,
  startedAt: task.startedAt,
})

export const isSameTaskRunIdentity = (
  task: { id?: string; sessionId?: string; currentAttemptID?: string; startedAt?: Date },
  run: TaskRun,
): boolean =>
  task.id === run.id &&
  task.sessionId === run.sessionId &&
  task.currentAttemptID === run.currentAttemptID &&
  task.startedAt === run.startedAt

export const isSameTaskRun = (task: BackgroundTask, run: TaskRun): boolean =>
  task.status === run.status && isSameTaskRunIdentity(task, run)
