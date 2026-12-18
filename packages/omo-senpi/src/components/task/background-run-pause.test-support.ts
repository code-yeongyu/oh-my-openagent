import { adaptInProcessHandle, adaptRpcHandle } from "../../../../senpi-task/src/manager/child-handle"
import type { ManagedRunner } from "../../../../senpi-task/src/manager/types"
import {
  cleanTurnEnd,
  lifecycleRecord,
  lifecycleSnapshot,
} from "../../../../senpi-task/src/runners/async-work.test-support"
import {
  createChildHandle,
  type ChildSessionListener,
} from "../../../../senpi-task/src/runners/in-process/child-handle"
import { createManualSettlementScheduler } from "../../../../senpi-task/src/runners/rpc/turn-settlement.test-support"
import { createHostSessionHandle } from "../../../../senpi-task/src/runners/rpc-host/handle"
import { FAKE_SESSION, event, fakeSessionPort } from "../../../../senpi-task/src/runners/rpc-host/handle.test-support"
import { createHostTaskParentWire } from "../../../../senpi-task/src/runners/rpc-host/task-parent-wire"

export function backgroundChild(mode: "in-process" | "process") {
  const port = fakeSessionPort()
  const listeners = new Set<ChildSessionListener>()
  const prompt = Promise.withResolvers<void>()
  const waiting = Promise.withResolvers<void>()
  const scheduler = createManualSettlementScheduler()
  const schedule: typeof scheduler.scheduler = (run, delay) => {
    waiting.resolve()
    return scheduler.scheduler(run, delay)
  }
  let waits: unknown = {
    children: 0,
    human: [],
    background: [{ source: "terminal-background-sessions", activeCount: 1, items: [{ id: "bash_4" }] }],
  }
  function emit(record: unknown) {
    const e = event(record)
    port.emitEvent(e)
    for (const listener of [...listeners]) listener(e)
  }
  const inherited = Promise.withResolvers<void>()
  const acknowledge = Promise.withResolvers<void>()
  const releases: number[][] = []
  const cancelled: unknown[] = []
  const engine = {
    async cancelForRun(owner: unknown) {
      cancelled.push(owner)
      return { released: true as const }
    },
    async pauseForRun() {
      inherited.resolve()
      await acknowledge.promise
      return { held: true, childSeq: 1 }
    },
    async resumeForRun(request: { parentPauseSeq: number; childSeqCutoff: number }) {
      releases.push([request.parentPauseSeq, request.childSeqCutoff])
      emit({ type: "agent_start" })
      return { released: true as const, otherHoldLive: false, turnId: "resumed" }
    },
  }
  const wire = createHostTaskParentWire({ ...engine, setClientInfo: async () => {} })
  const runner: ManagedRunner = {
    async start({ taskId }) {
      if (mode === "process")
        return adaptRpcHandle(
          createHostSessionHandle({
            client: { ...port, taskParentWire: () => wire },
            session: FAKE_SESSION,
            taskId,
            heartbeatIntervalMs: 60000,
            now: () => 1,
            closeGraceMs: 25,
            openDisposition: "attached",
            settlementScheduler: schedule,
          }),
        )
      return adaptInProcessHandle(
        createChildHandle({
          taskId,
          promptText: "go",
          asyncWork: { schedule },
          session: {
            ...engine,
            sessionId: "child",
            pauseView: { records: [] },
            holdInput: () => {
              throw new Error("unexpected guidance")
            },
            get lifecycle() {
              return lifecycleSnapshot(waits)
            },
            prompt: () => prompt.promise,
            subscribe(listener) {
              listeners.add(listener)
              return () => listeners.delete(listener)
            },
            steer: async () => "handled",
            followUp: async () => "handled",
            abort: async () => {},
            dispose: () => {},
            getLastAssistantText: () => undefined,
          },
        }),
      )
    },
  }
  return {
    runner,
    acknowledge,
    inherited,
    releases,
    cancelled,
    async reachBackground() {
      emit(lifecycleRecord(waits))
      for (const record of cleanTurnEnd("interim")) emit(record)
      prompt.resolve()
      await waiting.promise
    },
    finish() {
      waits = undefined
      emit(lifecycleRecord())
      for (const record of cleanTurnEnd("finished")) emit(record)
    },
  }
}
