import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { randomUUID } from "node:crypto"
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { clearBoulderState, readBoulderState, writeBoulderState } from "../../features/boulder-state"
import type { BoulderState } from "../../features/boulder-state"
import { _resetForTesting, registerAgentName } from "../../features/claude-code-session-state"
import { unsafeTestValue } from "../../../../../test-support/unsafe-test-value"

const { createAtlasHook } = await import("./index")

async function continuationPromptsAfterIdle(input: {
  testDirectory: string
  sessionID: string
  status: NonNullable<BoulderState["status"]>
}): Promise<number> {
  const planPath = join(input.testDirectory, "open-plan.md")
  writeFileSync(planPath, "# Plan\n\n## TODOs\n- [x] 1. Done\n- [ ] 2. Still open\n", "utf-8")
  writeBoulderState(input.testDirectory, {
    schema_version: 2,
    active_work_id: "work-open",
    active_plan: planPath,
    started_at: "2026-01-02T10:00:00.000Z",
    session_ids: [input.sessionID],
    plan_name: "open-plan",
    status: input.status,
    works: {
      "work-open": {
        work_id: "work-open",
        active_plan: planPath,
        plan_name: "open-plan",
        started_at: "2026-01-02T10:00:00.000Z",
        session_ids: [input.sessionID],
        status: input.status,
      },
    },
  })
  let prompts = 0
  const hook = createAtlasHook(
    unsafeTestValue<Parameters<typeof createAtlasHook>[0]>({
      directory: input.testDirectory,
      client: {
        session: {
          get: async () => ({ data: { id: input.sessionID } }),
          messages: async () => ({ data: [] }),
          status: async () => ({ data: {} }),
          prompt: async () => {
            prompts += 1
            return { data: {} }
          },
          promptAsync: async () => {
            prompts += 1
            return { data: {} }
          },
        },
      },
    }),
    { idleSettleMs: 0 },
  )
  await hook.handler({ event: { type: "session.idle", properties: { sessionID: input.sessionID } } })
  return prompts
}

describe("atlas hook idle-event complete boulder", () => {
  let testDirectory = ""

  beforeEach(() => {
    testDirectory = join(tmpdir(), `atlas-idle-complete-${randomUUID()}`)
    if (!existsSync(testDirectory)) {
      mkdirSync(testDirectory, { recursive: true })
    }
    clearBoulderState(testDirectory)
    _resetForTesting()
    registerAgentName("atlas")
  })

  afterEach(() => {
    clearBoulderState(testDirectory)
    if (existsSync(testDirectory)) {
      rmSync(testDirectory, { recursive: true, force: true })
    }
    _resetForTesting()
  })

  // #4744: a work that already reached "completed" is terminal; an idle must not restart its loop even when
  // its plan file counts open tasks again. The "active" case is the control that proves a dispatch is observable.
  it.each([
    { status: "active" as const, expectedPrompts: 1 },
    { status: "completed" as const, expectedPrompts: 0 },
  ])(
    "dispatches $expectedPrompts continuation prompt(s) for a $status work whose plan has an open task",
    async ({ status, expectedPrompts }) => {
      const prompts = await continuationPromptsAfterIdle({ testDirectory, sessionID: `ses_${status}`, status })
      expect(prompts).toBe(expectedPrompts)
    },
  )

  it("marks work completed with ended_at and elapsed_ms when progress is complete", async () => {
    // given
    const sessionID = "ses_complete"
    const planPath = join(testDirectory, "complete-plan.md")
    writeFileSync(planPath, "# Plan\n\n## TODOs\n- [x] 1. Done\n", "utf-8")
    writeBoulderState(testDirectory, {
      schema_version: 2,
      active_work_id: "work-complete",
      active_plan: planPath,
      started_at: "2026-01-02T10:00:00.000Z",
      session_ids: [sessionID],
      plan_name: "complete-plan",
      works: {
        "work-complete": {
          work_id: "work-complete",
          active_plan: planPath,
          plan_name: "complete-plan",
          started_at: "2026-01-02T10:00:00.000Z",
          session_ids: [sessionID],
          status: "active",
        },
      },
    })

    const hook = createAtlasHook(
      unsafeTestValue<Parameters<typeof createAtlasHook>[0]>({
        directory: testDirectory,
        client: {
          session: {
            get: async () => ({ data: { id: sessionID } }),
            messages: async () => ({ data: [] }),
            prompt: async () => ({ data: {} }),
            promptAsync: async () => ({ data: {} }),
          },
        },
      }),
    )

    // when
    await hook.handler({
      event: {
        type: "session.idle",
        properties: { sessionID },
      },
    })

    // then
    const work = readBoulderState(testDirectory)?.works?.["work-complete"]
    expect(work?.status).toBe("completed")
    expect(work?.ended_at).toBeString()
    expect((work?.elapsed_ms ?? 0) > 0).toBe(true)
  })
})
