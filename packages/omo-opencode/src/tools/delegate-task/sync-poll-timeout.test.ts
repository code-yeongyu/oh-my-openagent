declare const require: (name: string) => any
const { describe, test, expect, beforeEach, afterEach } = require("bun:test")
import { __setTimingConfig, __resetTimingConfig, getTimingConfig } from "./timing"
import { createVirtualClock } from "../../../../../test-support/virtual-clock"

function createMockCtx(aborted = false) {
  const controller = new AbortController()
  if (aborted) controller.abort()
  return {
    sessionID: "parent-session",
    messageID: "parent-message",
    agent: "test-agent",
    abort: controller.signal,
  }
}

function createNeverCompleteClient(sessionID: string, onAbort?: () => void) {
  return {
    session: {
      abort: async () => {
        onAbort?.()
      },
      messages: async () => ({
        data: [{ info: { id: "msg_001", role: "user", time: { created: 1000 } } }],
      }),
      status: async () => ({ data: { [sessionID]: { type: "idle" } } }),
    },
  }
}

// Each poll round advances the poller's virtual clock by stepMs; no case waits on a real timer.
async function withPollStep(stepMs: number, run: () => Promise<void>) {
  __setTimingConfig({ POLL_INTERVAL_MS: stepMs })
  await run()
}

describe("syncPollTimeoutMs threading", () => {
  beforeEach(() => {
    __setTimingConfig({
      POLL_INTERVAL_MS: 10,
      MIN_STABILITY_TIME_MS: 0,
      STABILITY_POLLS_REQUIRED: 1,
      MAX_POLL_TIME_MS: 5000,
    })
  })

  afterEach(() => {
    __resetTimingConfig()
  })

  describe("#given pollSyncSession timeoutMs input", () => {
    describe("#when custom timeout is provided", () => {
      test("#then custom timeout value is used", async () => {
        const { pollSyncSession } = require("./sync-session-poller")
        let abortCount = 0
        const mockClient = createNeverCompleteClient("ses_custom", () => {
          abortCount++
        })

        await withPollStep(60_000, async () => {
          const result = await pollSyncSession(
            createMockCtx(),
            mockClient,
            {
              sessionID: "ses_custom",
              agentToUse: "test-agent",
              ...createVirtualClock(),
              toastManager: null,
              taskId: undefined,
            },
            120_000,
          )

          expect(result).toBe(
            "Poll inactivity timeout reached after 120000ms without active OpenCode status for session ses_custom",
          )
          expect(abortCount).toBe(1)
        })
      })

      test("#then active OpenCode statuses do not consume the inactivity timeout", async () => {
        const { pollSyncSession } = require("./sync-session-poller")
        let abortCount = 0
        let statusCallCount = 0
        let messageCallCount = 0
        const mockClient = {
          session: {
            abort: async () => {
              abortCount++
            },
            messages: async () => {
              messageCallCount++
              return {
                data:
                  statusCallCount >= 3
                    ? [
                        { info: { id: "msg_001", role: "user", time: { created: 1000 } } },
                        {
                          info: { id: "msg_002", role: "assistant", time: { created: 2000 }, finish: "stop" },
                          parts: [{ type: "text", text: "done" }],
                        },
                      ]
                    : [{ info: { id: "msg_001", role: "user", time: { created: 1000 } } }],
              }
            },
            status: async () => {
              statusCallCount++
              if (statusCallCount === 1) return { data: { ses_active: { type: "busy" } } }
              if (statusCallCount === 2) return { data: { ses_active: { type: "retry" } } }
              return { data: { ses_active: { type: "idle" } } }
            },
          },
        }

        await withPollStep(60_000, async () => {
          const result = await pollSyncSession(
            createMockCtx(),
            mockClient,
            {
              sessionID: "ses_active",
              agentToUse: "oracle",
              ...createVirtualClock(),
              toastManager: null,
              taskId: undefined,
            },
            120_000,
          )

          expect(result).toBeNull()
          expect(abortCount).toBe(0)
          expect(statusCallCount).toBe(3)
          expect(messageCallCount).toBe(3)
        })
      })

      test("#then a busy session whose messages already look complete is not cut short until it goes idle", async () => {
        const { pollSyncSession } = require("./sync-session-poller")
        let statusCallCount = 0
        const completeMessages = [
          { info: { id: "msg_001", role: "user", time: { created: 1000 } } },
          {
            info: { id: "msg_002", role: "assistant", time: { created: 2000 }, finish: "stop" },
            parts: [{ type: "text", text: "done" }],
          },
        ]
        const mockClient = {
          session: {
            abort: async () => {},
            messages: async () => ({ data: completeMessages }),
            status: async () => {
              statusCallCount++
              return { data: { ses_busy_complete: { type: statusCallCount < 5 ? "busy" : "idle" } } }
            },
          },
        }

        await withPollStep(1_000, async () => {
          const result = await pollSyncSession(
            createMockCtx(),
            mockClient,
            {
              sessionID: "ses_busy_complete",
              agentToUse: "oracle",
              ...createVirtualClock(),
              toastManager: null,
              taskId: undefined,
            },
            120_000,
          )

          expect(result).toBeNull()
          expect(statusCallCount).toBe(5)
        })
      })

      test("#then message progress under a constant busy status keeps resetting the inactivity timeout", async () => {
        const { pollSyncSession } = require("./sync-session-poller")
        let abortCount = 0
        let statusCallCount = 0
        let messageCallCount = 0
        const mockClient = {
          session: {
            abort: async () => {
              abortCount++
            },
            messages: async () => {
              messageCallCount++
              const turns = Array.from({ length: messageCallCount }, (_, index) => ({
                info: {
                  id: `msg_a${String(index + 2).padStart(3, "0")}`,
                  role: "assistant",
                  time: { created: 2000 + index },
                  finish: "tool-calls",
                },
                parts: [{ type: "text", text: `step ${index}` }],
              }))
              const done =
                statusCallCount >= 300
                  ? [
                      {
                        info: { id: "msg_a999", role: "assistant", time: { created: 9000 }, finish: "stop" },
                        parts: [{ type: "text", text: "done" }],
                      },
                    ]
                  : []
              return { data: [{ info: { id: "msg_001", role: "user", time: { created: 1000 } } }, ...turns, ...done] }
            },
            status: async () => {
              statusCallCount++
              return { data: { ses_progress: { type: statusCallCount < 300 ? "busy" : "idle" } } }
            },
          },
        }

        await withPollStep(1_000, async () => {
          const result = await pollSyncSession(
            createMockCtx(),
            mockClient,
            {
              sessionID: "ses_progress",
              agentToUse: "oracle",
              ...createVirtualClock(),
              toastManager: null,
              taskId: undefined,
              maxAssistantTurns: 1_000,
            },
            120_000,
          )

          expect(result).toBeNull()
          expect(abortCount).toBe(0)
          expect(statusCallCount).toBe(300)
          expect(messageCallCount).toBeGreaterThan(20)
        })
      })

      test("#then a child looping through turns while busy is stopped by the assistant turn budget", async () => {
        const { pollSyncSession } = require("./sync-session-poller")
        let abortCount = 0
        let messageCallCount = 0
        const mockClient = {
          session: {
            abort: async () => {
              abortCount++
            },
            messages: async () => {
              messageCallCount++
              const turns = Array.from({ length: messageCallCount }, (_, index) => ({
                info: {
                  id: `msg_a${String(index + 2).padStart(3, "0")}`,
                  role: "assistant",
                  time: { created: 2000 + index },
                  finish: "tool-calls",
                },
                parts: [{ type: "text", text: `loop ${index}` }],
              }))
              return { data: [{ info: { id: "msg_001", role: "user", time: { created: 1000 } } }, ...turns] }
            },
            status: async () => ({ data: { ses_loop: { type: "busy" } } }),
          },
        }

        await withPollStep(1_000, async () => {
          const result = await pollSyncSession(
            createMockCtx(),
            mockClient,
            {
              sessionID: "ses_loop",
              agentToUse: "oracle",
              ...createVirtualClock(),
              toastManager: null,
              taskId: undefined,
              maxAssistantTurns: 3,
            },
            120_000,
          )

          expect(result).toContain("exceeded 3 assistant turns")
          expect(abortCount).toBe(1)
        })
      })
    })

    describe("#when the limits are configured as 0", () => {
      test("#then timeoutMs 0 never aborts an idle child, however long it stays silent", async () => {
        const { pollSyncSession } = require("./sync-session-poller")
        let abortCount = 0
        let messageCallCount = 0
        const mockClient = {
          session: {
            abort: async () => {
              abortCount++
            },
            messages: async () => {
              messageCallCount++
              const finished =
                messageCallCount > 30
                  ? [
                      {
                        info: { id: "msg_002", role: "assistant", time: { created: 2000 }, finish: "stop" },
                        parts: [{ type: "text", text: "done" }],
                      },
                    ]
                  : []
              return { data: [{ info: { id: "msg_001", role: "user", time: { created: 1000 } } }, ...finished] }
            },
            status: async () => ({ data: { ses_never: { type: "idle" } } }),
          },
        }

        // every clock read advances 10 minutes, so the silence lasts many hours before the child finishes
        await withMockedDateNow(600_000, async () => {
          const result = await pollSyncSession(
            createMockCtx(),
            mockClient,
            {
              sessionID: "ses_never",
              agentToUse: "test-agent",
              toastManager: null,
              taskId: undefined,
            },
            0,
          )

          expect(result).toBeNull()
          expect(abortCount).toBe(0)
          expect(messageCallCount).toBeGreaterThan(30)
        })
      })

      test("#then maxAssistantTurns 0 lets a child take any number of turns", async () => {
        const { pollSyncSession } = require("./sync-session-poller")
        let abortCount = 0
        let messageCallCount = 0
        const mockClient = {
          session: {
            abort: async () => {
              abortCount++
            },
            messages: async () => {
              messageCallCount++
              const done = messageCallCount > 8
              const turns = Array.from({ length: Math.min(messageCallCount, 8) }, (_, index) => ({
                info: {
                  id: `msg_a${String(index + 2).padStart(3, "0")}`,
                  role: "assistant",
                  time: { created: 2000 + index },
                  finish: done && index === 7 ? "stop" : "tool-calls",
                },
                parts: [{ type: "text", text: `turn ${index}` }],
              }))
              return { data: [{ info: { id: "msg_001", role: "user", time: { created: 1000 } } }, ...turns] }
            },
            status: async () => ({ data: { ses_turns: { type: messageCallCount > 8 ? "idle" : "busy" } } }),
          },
        }

        await withMockedDateNow(1_000, async () => {
          const result = await pollSyncSession(
            createMockCtx(),
            mockClient,
            {
              sessionID: "ses_turns",
              agentToUse: "oracle",
              toastManager: null,
              taskId: undefined,
              maxAssistantTurns: 0,
            },
            120_000,
          )

          expect(result).toBeNull()
          expect(abortCount).toBe(0)
        })
      })
    })

    describe("#when timeoutMs is omitted", () => {
      test("#then default timeout constant is used", async () => {
        const { pollSyncSession } = require("./sync-session-poller")
        const mockClient = createNeverCompleteClient("ses_default")
        const { MAX_POLL_TIME_MS } = getTimingConfig()

        await withPollStep(300_000, async () => {
          const result = await pollSyncSession(createMockCtx(), mockClient, {
            sessionID: "ses_default",
            agentToUse: "test-agent",
            ...createVirtualClock(),
            toastManager: null,
            taskId: undefined,
          })

          expect(result).toBe(
            `Poll inactivity timeout reached after ${MAX_POLL_TIME_MS}ms without active OpenCode status for session ses_default`,
          )
        })
      })

      test("#then MAX_POLL_TIME_MS override is respected for backward compatibility", async () => {
        const { pollSyncSession } = require("./sync-session-poller")
        const mockClient = createNeverCompleteClient("ses_legacy")

        __setTimingConfig({ MAX_POLL_TIME_MS: 120_000 })

        await withPollStep(60_000, async () => {
          const result = await pollSyncSession(createMockCtx(), mockClient, {
            sessionID: "ses_legacy",
            agentToUse: "test-agent",
            ...createVirtualClock(),
            toastManager: null,
            taskId: undefined,
          })

          expect(result).toBe(
            "Poll inactivity timeout reached after 120000ms without active OpenCode status for session ses_legacy",
          )
        })
      })
    })

    describe("#when timeoutMs is lower than minimum guard", () => {
      test("#then minimum 50ms timeout is enforced", async () => {
        const { pollSyncSession } = require("./sync-session-poller")
        const mockClient = createNeverCompleteClient("ses_guard")

        await withPollStep(25, async () => {
          const result = await pollSyncSession(
            createMockCtx(),
            mockClient,
            {
              sessionID: "ses_guard",
              agentToUse: "test-agent",
              ...createVirtualClock(),
              toastManager: null,
              taskId: undefined,
            },
            10,
          )

          expect(result).toBe(
            "Poll inactivity timeout reached after 50ms without active OpenCode status for session ses_guard",
          )
        })
      })
    })
  })

  describe("#given unstable-agent-task path", () => {
    describe("#when syncPollTimeoutMs is set in executor context", () => {
      test("#then unstable path uses configured timeout budget", async () => {
        const { executeUnstableAgentTask } = require("./unstable-agent-task")

        let statusCallCount = 0
        const mockClient = {
          session: {
            status: async () => {
              statusCallCount++
              return { data: { ses_unstable: { type: "idle" } } }
            },
            messages: async () => ({
              data: [
                {
                  info: { id: "msg_001", role: "assistant", time: { created: 2000 } },
                  parts: [{ type: "text", text: "unstable path done" }],
                },
              ],
            }),
          },
        }

        const mockManager = {
          launch: async () => ({ id: "task_001", sessionId: "ses_unstable", status: "running" }),
          getTask: () => ({ id: "task_001", sessionId: "ses_unstable", status: "running" }),
        }

        const result = await executeUnstableAgentTask(
          {
            description: "unstable timeout threading",
            prompt: "run",
            category: "unspecified-low",
            run_in_background: false,
            load_skills: [],
            command: undefined,
          },
          createMockCtx(),
          {
            manager: mockManager,
            client: mockClient,
            syncPollTimeoutMs: 1,
          },
          {
            sessionID: "parent-session",
            messageID: "parent-message",
            model: "gpt-test",
            agent: "test-agent",
          },
          "test-agent",
          undefined,
          undefined,
          "gpt-test",
        )

        expect(statusCallCount).toBeLessThanOrEqual(1)
        expect(result).toContain("SUPERVISED TASK TIMED OUT")
        expect(result).toContain("Timeout budget: 1ms")
      })
    })
  })
})
