import type { ChildHandle, CreateChildSession, InProcessRunnerLike } from "@oh-my-opencode/senpi-task"

import type { ComponentLogger } from "../../extension/types"

const DEFAULT_DEADLINE_MS = 5 * 60_000

type TaskRuntime = typeof import("#omo-task-runtime")
export type StartChildInput = Parameters<InProcessRunnerLike["start"]>[0]
/** `released` settles once a child that started (even after the run returned) has been disposed. */
export type InProcessMemoryChildState = { cancelled: boolean; cancel?: () => void; released?: Promise<void> }

export type MemoryChildResult =
  | { readonly status: "completed" }
  | { readonly status: "failed"; readonly cause: "session_create_failed" | "deadline" | "cancelled" }
  | {
      readonly status: "failed"
      readonly cause: "child_failed"
      readonly exit?: { readonly code: number | null; readonly signal: NodeJS.Signals | null }
    }

export interface RunInProcessMemoryChildInput {
  readonly runId: string
  readonly deadlineMs?: number
  readonly state: InProcessMemoryChildState
  readonly logger?: ComponentLogger
  readonly createRunner?: (options: { readonly createSession?: CreateChildSession }) => InProcessRunnerLike
  readonly createSession?: CreateChildSession
  readonly setup: () => Promise<void>
  readonly buildStart: (taskRuntime: TaskRuntime) => StartChildInput
  readonly onHandle?: (handle: ChildHandle) => void
  readonly onState?: (state: InProcessMemoryChildState) => void
  readonly onSetupSettled?: () => void
}

export async function runInProcessMemoryChild(input: RunInProcessMemoryChildInput): Promise<MemoryChildResult> {
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined
  let deadlineReached = false
  let resolveCancelled: (() => void) | undefined
  let disposal: Promise<void> | undefined
  const cancelled = new Promise<"cancelled">((resolve) => {
    resolveCancelled = () => resolve("cancelled")
  })
  input.state.cancel = () => {
    input.state.cancelled = true
    resolveCancelled?.()
  }
  input.onState?.(input.state)
  const deadline = new Promise<"deadline">((resolve) => {
    deadlineTimer = setTimeout(
      () => {
        deadlineReached = true
        resolve("deadline")
      },
      Math.max(0, input.deadlineMs ?? DEFAULT_DEADLINE_MS),
    )
    deadlineTimer.unref?.()
  })
  const expired = (): boolean => deadlineReached || input.state.cancelled
  const disposeOnce = (handle: ChildHandle, abort: boolean): Promise<void> => {
    if (disposal !== undefined) return disposal
    if (abort) {
      disposal = abortAndDispose(handle, input.logger, input.runId)
      return disposal
    }
    handle.dispose()
    disposal = Promise.resolve()
    return disposal
  }
  const setup = (async (): Promise<ChildHandle | undefined> => {
    await input.setup()
    if (expired()) {
      input.onSetupSettled?.()
      return undefined
    }
    input.onSetupSettled?.()
    const taskRuntime = await import("#omo-task-runtime")
    if (expired()) return undefined
    const runner =
      input.createRunner?.(input.createSession === undefined ? {} : { createSession: input.createSession }) ??
      taskRuntime.createInProcessJudgeRunner(
        input.createSession === undefined ? {} : { createSession: input.createSession },
      )
    return runner.start(input.buildStart(taskRuntime))
  })()
  const setupResult = setup.then(
    (handle) => {
      if (handle === undefined) return undefined
      if (expired()) {
        void disposeOnce(handle, true)
        return undefined
      }
      input.onHandle?.(handle)
      return handle
    },
    (error: unknown) => {
      if (expired()) return undefined
      throw error
    },
  )
  try {
    const settled = await Promise.race([setupResult, deadline, cancelled])
    if (settled === "deadline") {
      input.state.cancel?.()
      void setup.then(
        (handle) => {
          if (handle !== undefined) void disposeOnce(handle, true)
        },
        () => undefined,
      )
      return { status: "failed", cause: "deadline" }
    }
    if (settled === "cancelled" || settled === undefined) {
      if (settled === "cancelled") {
        const handle = await setupResult.catch(() => undefined)
        if (handle !== undefined) await disposeOnce(handle, true)
        else if (disposal !== undefined) await disposal
      }
      return { status: "failed", cause: deadlineReached && settled !== "cancelled" ? "deadline" : "cancelled" }
    }
    const turn = await Promise.race([settled.waitForIdle(), deadline, cancelled])
    if (turn === "deadline" || turn === "cancelled") {
      input.state.cancelled = true
      await disposeOnce(settled, true)
      return { status: "failed", cause: turn === "deadline" ? "deadline" : "cancelled" }
    }
    if (turn.status !== "completed") {
      const exit = turn.status === "error" ? turn.failure.exit : undefined
      return {
        status: "failed",
        cause: "child_failed",
        ...(exit === undefined || exit.kind === "spawn_error" || (exit.code === null && exit.signal === null)
          ? {}
          : { exit: { code: exit.code, signal: exit.signal } }),
      }
    }
    return { status: "completed" }
  } catch (error: unknown) {
    input.logger?.warn("memory child session creation failed", {
      error: describe(error),
      runId: input.runId,
    })
    return { status: "failed", cause: "session_create_failed" }
  } finally {
    clearTimeout(deadlineTimer)
    input.state.cancel = undefined
    input.state.released = setup.then(
      (handle) => (handle === undefined ? undefined : disposeOnce(handle, expired())),
      () => undefined,
    )
  }
}

/** Abort the child's turn, then dispose it even when the abort itself failed. */
async function abortAndDispose(handle: ChildHandle, logger: ComponentLogger | undefined, runId: string): Promise<void> {
  try {
    await handle.abort()
  } catch (error) {
    logger?.warn("memory child abort failed", { error: describe(error), runId })
  } finally {
    handle.dispose()
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
