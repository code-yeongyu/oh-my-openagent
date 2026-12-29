import { describe, expect, test } from "bun:test"

import { IdleInjectionCoordinator, IdleInjectionRetiredError } from "../../extension/idle-injection-coordinator"
import type { SenpiExtensionAPI } from "../../extension/types"
import { createParentNotifier } from "./parent-notifier"

type SentMessage = { readonly message: Record<string, unknown>; readonly options: Record<string, unknown> | undefined }
type SentUserMessage = {
  readonly content: string | readonly Record<string, unknown>[]
  readonly options: { deliverAs?: "steer" | "followUp" } | undefined
}

function fakePi(): SenpiExtensionAPI & { readonly sent: SentMessage[]; readonly userSent: SentUserMessage[] } {
  const sent: SentMessage[] = []
  const userSent: SentUserMessage[] = []
  return {
    sent,
    userSent,
    on: () => undefined,
    registerTool: () => undefined,
    registerCommand: () => undefined,
    registerFlag: () => undefined,
    getFlag: () => undefined,
    sendMessage: (message, options) => {
      sent.push({ message, options })
    },
    sendUserMessage: (content, options) => {
      userSent.push({ content, options })
    },
    registerMessageRenderer: () => undefined,
  }
}

type Delivered = { content: string; deliverAs: "steer" | "followUp"; runRefs: readonly unknown[] }

// A manually-driven flush scheduler stands in for the production batch-window timer so the tests
// control exactly when the deferred flush runs (everything enqueued before it batches together).
function coordinatorWithManualFlush(delivered: Delivered[]): {
  coordinator: IdleInjectionCoordinator
  runFlush: () => void
} {
  let pending: (() => void) | undefined
  const coordinator = new IdleInjectionCoordinator(
    (_message, options) => {
      delivered.push({
        content: options.items.map((item) => item.content).join("\n\n"),
        deliverAs: options.deliverAs,
        runRefs: options.items.map((item) => item.runRef),
      })
    },
    {
      scheduleFlush: (flush) => {
        pending = flush
      },
    },
  )
  return {
    coordinator,
    runFlush: () => {
      pending?.()
      pending = undefined
    },
  }
}

const completionDetails = [
  {
    task_id: "st_1",
    name: "worker",
    status: "completed" as const,
    model: "chatgpt-subscription/gpt-5.6-luna-fast",
    duration_ms: 10,
    final_response: "ok",
    continuation_hint: "continue",
  },
]

function completionMessage(taskId: string) {
  return {
    customType: "senpi-task.completion" as const,
    content: `${taskId} completed`,
    display: false,
    details: [{ ...completionDetails[0]!, task_id: taskId }],
    triggerTurn: true,
  }
}

describe("createParentNotifier batched injection delivery", () => {
  test("#given a completion #when enqueued through the coordinator #then hidden metadata is preserved", () => {
    const enqueued: unknown[] = []
    const coordinator = {
      enqueue: (injection: unknown) => {
        enqueued.push(injection)
        return true
      },
      scheduleFlush: () => undefined,
    } as unknown as IdleInjectionCoordinator
    const notifier = createParentNotifier(fakePi(), coordinator, () => true)

    notifier.enqueue(completionMessage("st_1"))

    expect(enqueued).toEqual([
      {
        key: "task-completion:st_1",
        source: "task-completion",
        runRef: { kind: "task", id: "st_1" },
        customType: "senpi-task.completion",
        content: "st_1 completed",
        display: false,
        details: [{ ...completionDetails[0], task_id: "st_1" }],
        onDeliveryFailed: expect.any(Function),
      },
    ])
  })

  test("#given a completion accepted inside the batch window #when the coordinator retires before the flush #then the engine is told delivery failed", () => {
    // given a streaming parent, so the completion sits in the batch window
    const delivered: Delivered[] = []
    const failures: Array<{ taskIds: readonly string[]; error: unknown }> = []
    const { coordinator } = coordinatorWithManualFlush(delivered)
    const notifier = createParentNotifier(
      fakePi(),
      coordinator,
      () => true,
      (taskIds, error) => {
        failures.push({ taskIds, error })
      },
    )
    notifier.enqueue(completionMessage("st_1"))

    // when the session shuts down (/reload) before the batch window closes
    coordinator.retire()

    // then the completion is reported undelivered - the receipt senpi-task needs to roll notified_epoch
    // back so the post-reload reconcile redelivers it
    expect(delivered).toHaveLength(0)
    expect(failures).toHaveLength(1)
    expect(failures[0]?.taskIds).toEqual(["st_1"])
    expect(failures[0]?.error).toBeInstanceOf(IdleInjectionRetiredError)
  })

  test("#given a retired coordinator #when a completion enqueues #then it throws instead of reporting a phantom delivery", () => {
    // given
    const delivered: Delivered[] = []
    const { coordinator } = coordinatorWithManualFlush(delivered)
    const notifier = createParentNotifier(fakePi(), coordinator, () => true)
    coordinator.retire()

    // when / then: the engine's only synchronous failure signal is a throw; swallowing it here is what
    // persists notified_epoch for a completion the parent never saw
    expect(() => notifier.enqueue(completionMessage("st_1"))).toThrow(IdleInjectionRetiredError)
    expect(delivered).toHaveLength(0)
  })

  test("#given one completion #when enqueued #then it defers through the coordinator and flushes as ONE steer", () => {
    // given
    const delivered: Delivered[] = []
    const { coordinator, runFlush } = coordinatorWithManualFlush(delivered)
    const pi = fakePi()
    const notifier = createParentNotifier(pi, coordinator, () => true)

    // when: the parent is STREAMING, so the completion collects in the batch window
    notifier.enqueue(completionMessage("st_1"))

    // then nothing delivers synchronously (the batch window is open)
    expect(delivered).toHaveLength(0)
    expect(pi.sent).toHaveLength(0)

    // when the batch window closes
    runFlush()

    // then exactly one steer injection carries the completion
    expect(delivered).toHaveLength(1)
    expect(delivered[0]?.content).toContain("st_1 completed")
    expect(delivered[0]?.deliverAs).toBe("steer")
    expect(pi.userSent).toHaveLength(0)
  })

  test("#given completions from different runs #when the batch window closes #then one admission carries each completion with its own reference", () => {
    // given
    const delivered: Delivered[] = []
    const { coordinator, runFlush } = coordinatorWithManualFlush(delivered)
    const pi = fakePi()
    const notifier = createParentNotifier(pi, coordinator, () => true)

    // when two children complete inside the same batch window (streaming parent)
    notifier.enqueue(completionMessage("st_1"))
    notifier.enqueue(completionMessage("st_2"))
    runFlush()

    // then one admission carries both, each item tagged with its own run
    expect(delivered).toHaveLength(1)
    expect(delivered[0]?.deliverAs).toBe("steer")
    expect(delivered[0]?.content).toMatch(/st_1 completed[\s\S]*st_2 completed/)
    expect(delivered[0]?.runRefs).toEqual([
      { kind: "task", id: "st_1" },
      { kind: "task", id: "st_2" },
    ])
  })

  test("#given a re-enqueue of the same completion #when the batch window closes #then the key dedupes to one entry", () => {
    // given
    const delivered: Delivered[] = []
    const { coordinator, runFlush } = coordinatorWithManualFlush(delivered)
    const notifier = createParentNotifier(fakePi(), coordinator, () => true)

    // when the engine's sync-throw retry re-enqueues the same message (streaming parent)
    notifier.enqueue(completionMessage("st_1"))
    notifier.enqueue(completionMessage("st_1"))
    runFlush()

    // then it never double-injects
    expect(delivered).toHaveLength(1)
    expect(delivered[0]?.content.match(/st_1 completed/g)).toHaveLength(1)
  })

  test("#given an IDLE parent #when two completions land in the same tick #then one microtask steer carries both", async () => {
    // given: no manual scheduler - the idle path flushes itself on the next microtask
    const delivered: Delivered[] = []
    const coordinator = new IdleInjectionCoordinator((_message, options) => {
      delivered.push({
        content: options.items.map((item) => item.content).join("\n\n"),
        deliverAs: options.deliverAs,
        runRefs: options.items.map((item) => item.runRef),
      })
    })
    const notifier = createParentNotifier(fakePi(), coordinator, () => false)

    // when both completions land in the same tick
    notifier.enqueue(completionMessage("st_1"))
    notifier.enqueue(completionMessage("st_2"))
    expect(delivered).toHaveLength(0)
    await Promise.resolve()

    // then delivery is immediate (no exit race in print mode) and still batched into ONE steer
    expect(delivered).toHaveLength(1)
    expect(delivered[0]?.deliverAs).toBe("steer")
    expect(delivered[0]?.content).toMatch(/st_1 completed[\s\S]*st_2 completed/)
  })

  test("#given a delivery listener #when the batch window closes #then each completion is reported delivered only after the flush", () => {
    // given a streaming parent and a listener for delivered completions
    const delivered: Delivered[] = []
    const reported: string[] = []
    const { coordinator, runFlush } = coordinatorWithManualFlush(delivered)
    const notifier = createParentNotifier(
      fakePi(),
      coordinator,
      () => true,
      undefined,
      undefined,
      (detail) => {
        reported.push(detail.task_id)
      },
    )

    // when two completions enqueue inside the batch window
    notifier.enqueue(completionMessage("st_1"))
    notifier.enqueue(completionMessage("st_2"))

    // then nothing is reported while the parent has not seen them
    expect(reported).toEqual([])

    // when the batch window closes
    runFlush()

    // then each delivered completion is reported once
    expect(delivered).toHaveLength(1)
    expect(reported).toEqual(["st_1", "st_2"])
  })

  test("#given a delivery listener #when the flush fails or the coordinator retires #then no completion is reported delivered", () => {
    // given a coordinator whose delivery throws, and one that retires before its flush
    const reported: string[] = []
    const failures: string[] = []
    const onDelivered = (detail: { readonly task_id: string }) => reported.push(detail.task_id)
    const onDeliveryFailed = (taskIds: readonly string[]) => failures.push(...taskIds)
    const throwing = new IdleInjectionCoordinator(
      () => {
        throw new Error("host send failed")
      },
      { scheduleFlush: () => undefined },
    )
    const retiring = coordinatorWithManualFlush([])

    // when
    createParentNotifier(fakePi(), throwing, () => true, onDeliveryFailed, undefined, onDelivered).enqueue(
      completionMessage("st_1"),
    )
    expect(() => throwing.flushOnIdle()).toThrow("host send failed")
    createParentNotifier(fakePi(), retiring.coordinator, () => true, onDeliveryFailed, undefined, onDelivered).enqueue(
      completionMessage("st_2"),
    )
    retiring.coordinator.retire()

    // then both go to the rollback receipt and neither is reported delivered
    expect(failures).toEqual(["st_1", "st_2"])
    expect(reported).toEqual([])
  })

  test("#given no coordinator and a delivery listener #when the direct steer is sent #then the completion is reported delivered", () => {
    // given
    const reported: string[] = []
    const notifier = createParentNotifier(fakePi(), undefined, undefined, undefined, undefined, (detail) => {
      reported.push(detail.task_id)
    })

    // when
    notifier.enqueue(completionMessage("st_1"))

    // then
    expect(reported).toEqual(["st_1"])
  })

  test("#given no coordinator is wired #when a completion enqueues #then it falls back to a direct steer on the renderer channel", () => {
    // given
    const pi = fakePi()
    const notifier = createParentNotifier(pi)

    // when
    notifier.enqueue(completionMessage("st_1"))

    // then the completion still steers into the running turn through the rich channel
    expect(pi.sent).toHaveLength(1)
    expect(pi.sent[0]?.options).toMatchObject({ triggerTurn: true, deliverAs: "steer" })
    expect(pi.sent[0]?.message.customType).toBe("senpi-task.completion")
  })
})
