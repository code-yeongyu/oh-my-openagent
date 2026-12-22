import { afterEach, describe, expect, test } from "bun:test"

import { AGENT_INTERACTION_POLICIES } from "../../agents"
import type { SendInput, SendOutcome } from "../../steering"
import { FakeRunner, baseSpec, cleanupProjects, flush, makeManager, settings } from "../../manager/__fixtures__/manager-fakes"
import { runTaskCancel } from "./cancel"
import { createMemberScopedTaskSendTool, createTaskSendTool, runTaskSend } from "./send"
import type { TeamToolsService } from "../team/types"
import type { SendManager } from "./types"

afterEach(cleanupProjects)

function spyManager(outcome: SendOutcome): { manager: SendManager; sendCalls: SendInput[] } {
  const sendCalls: SendInput[] = []
  const manager: SendManager = {
    sendToTask: (input) => {
      sendCalls.push(input)
      return Promise.resolve(outcome)
    },
    list: () => [],
  }
  return { manager, sendCalls }
}

function fail(name: string): never {
  throw new Error(`fake TeamToolsService.${name} not configured`)
}

const fakeTeamToolsService: TeamToolsService = {
  createTeam: () => Promise.resolve(fail("createTeam")),
  deleteTeam: () => Promise.resolve(fail("deleteTeam")),
  sendMessage: () => Promise.resolve(fail("sendMessage")),
  status: () => Promise.resolve(fail("status")),
  listTeams: () => Promise.resolve(fail("listTeams")),
  createTask: () => Promise.resolve(fail("createTask")),
  listTasks: () => Promise.resolve(fail("listTasks")),
  updateTask: () => Promise.resolve(fail("updateTask")),
  getTask: () => Promise.resolve(fail("getTask")),
  requestShutdown: () => Promise.resolve(fail("requestShutdown")),
  approveShutdown: () => Promise.resolve(fail("approveShutdown")),
  rejectShutdown: () => Promise.resolve(fail("rejectShutdown")),
}

describe("runTaskSend", () => {
  test("#given task_send tool factories #when tools are created #then both expose custom call and result renderers", () => {
    const { manager } = spyManager({ kind: "not_found", reason: "unused", suggestion: "unused" })

    const leadTool = createTaskSendTool({ manager })
    const memberTool = createMemberScopedTaskSendTool({
      manager,
      service: fakeTeamToolsService,
      teamRunId: "team-run-1",
      from: "builder",
    })

    expect(typeof leadTool.renderCall).toBe("function")
    expect(typeof leadTool.renderResult).toBe("function")
    expect(typeof memberTool.renderCall).toBe("function")
    expect(typeof memberTool.renderResult).toBe("function")
  })

  test("#given a running child #when a message is sent #then it is delivered as steer", async () => {
    const { manager } = makeManager({})
    const started = await manager.start(baseSpec({ parent_session_id: "p1" }))
    if (started.kind !== "started") throw new Error("expected started")

    const result = await runTaskSend(manager, { to: started.task_id, message: "keep going" }, "p1")

    expect(result.details.kind).toBe("steered")
    if (result.details.kind !== "steered") throw new Error("expected steered")
    expect(result.details.delivered).toBe("steer")
    expect(result.details.task_id).toBe(started.task_id)
  })

  test("resolved send and cancel results carry the session-local nickname without replacing the canonical ID", async () => {
    const { manager } = makeManager({
      config: settings({ nicknames: { sets: { moon: ["Selene"] }, default: "moon" } }),
    })
    const started = await manager.start(baseSpec({ parent_session_id: "p1", name: "worker" }))
    if (started.kind !== "started") throw new Error("expected started")
    const foreign = await runTaskSend(manager, { to: started.task_id, message: "not authorized" }, "other")
    expect(foreign.details.kind).toBe("not_found")
    expect(foreign.details).not.toHaveProperty("nickname")
    const alias = await runTaskSend(manager, { to: "Selene", message: "follow-up by nickname" }, "p1")
    expect(alias.details).toMatchObject({ kind: "steered", task_id: started.task_id, nickname: "Selene" })
    const sent = await runTaskSend(manager, { to: "worker", message: "keep going" }, "p1")
    expect(sent.details).toMatchObject({ kind: "steered", task_id: started.task_id, name: "worker", nickname: "Selene" })
    const cancelled = await runTaskCancel(manager, { task_id: started.task_id }, "p1")
    expect(cancelled.details).toMatchObject({
      kind: "cancelled", task_id: started.task_id, name: "worker", nickname: "Selene",
    })
  })

  test("#given a caller session id #when sending #then callerSessionId is injected into the steering call", async () => {
    const { manager, sendCalls } = spyManager({
      kind: "steered",
      task_id: "st_00000001",
      status: "running",
      delivered: "steer",
    })

    await runTaskSend(manager, { to: "st_00000001", message: "hi" }, "session-42")

    expect(sendCalls[0]?.callerSessionId).toBe("session-42")
    expect(sendCalls[0]?.allScope).toBeUndefined()
  })

  test("#given all_scope true #when sending #then allScope is forwarded to the engine", async () => {
    const { manager, sendCalls } = spyManager({
      kind: "steered",
      task_id: "st_00000001",
      status: "running",
      delivered: "steer",
    })

    await runTaskSend(manager, { to: "st_00000001", message: "hi", all_scope: true }, "session-42")

    expect(sendCalls[0]?.allScope).toBe(true)
    expect(sendCalls[0]?.deliverAs).toBe("steer")
  })

  test("#given plain-text send without a message #when sent #then it is rejected before routing", async () => {
    const { manager, sendCalls } = spyManager({ kind: "not_found", reason: "unused", suggestion: "unused" })

    const result = await runTaskSend(manager, { to: "alpha" }, "lead-session")

    expect(result.details).toEqual({ kind: "invalid_arguments", reason: "message is required" })
    expect(sendCalls).toEqual([])
  })

  test("#given redispatch without a message #when sent #then the task is re-dispatched in one step (senpi#3266)", async () => {
    // given
    const dispatched: Array<{ readonly idOrName: string; readonly callerSessionId?: string }> = []
    const manager = {
      sendToTask: () => Promise.resolve({ kind: "not_found" as const, reason: "unused", suggestion: "unused" }),
      list: () => [],
      redispatchTask: (idOrName: string, callerSessionId?: string) => {
        dispatched.push({ idOrName, callerSessionId })
        return Promise.resolve({ kind: "redispatched" as const, task_id: idOrName, run_epoch: 3 })
      },
    }

    // when
    const result = await runTaskSend(manager, { to: "st_00000009", redispatch: true }, "lead-session")

    // then
    expect(dispatched).toEqual([{ idOrName: "st_00000009", callerSessionId: "lead-session" }])
    expect(result.details.kind).toBe("redispatched")
  })

  test("a foreign canonical name wins over a local nickname for send and redispatch", async () => {
    const { manager, store, inProcess } = makeManager()
    const local = await manager.start(baseSpec({ parent_session_id: "local", name: "worker" }))
    const foreign = await manager.start(baseSpec({ parent_session_id: "foreign", name: "beta" }))
    if (local.kind !== "started" || foreign.kind !== "started") throw new Error("expected both children")
    store.mutate(local.task_id, (record) => ({ ...record, nickname: "beta" }))
    const sent = await runTaskSend(manager, { to: "beta", message: "with scope", all_scope: true }, "local")
    expect(sent.details).toMatchObject({ kind: "steered", task_id: foreign.task_id })
    expect(inProcess.handles.get(local.task_id)?.steerCalls).toEqual([])
    for (const { task_id } of [local, foreign]) {
      store.mutate(task_id, (record) => ({
        ...record,
        awaiting_input: { reason: "resumed_turn_aborted", since: new Date().toISOString() },
      }))
    }
    const restarted = await runTaskSend(manager, { to: "beta", redispatch: true, all_scope: true }, "local")
    expect(restarted.details).toMatchObject({ kind: "redispatched", task_id: foreign.task_id })
    expect(manager.get(local.task_id)?.awaiting_input?.reason).toBe("resumed_turn_aborted")
  })

  test("a foreign canonical name cannot change locally scoped nickname controls", async () => {
    const { manager, store } = makeManager()
    const local = await manager.start(baseSpec({ parent_session_id: "local", name: "worker" }))
    const foreign = await manager.start(baseSpec({ parent_session_id: "foreign", name: "beta" }))
    if (local.kind !== "started" || foreign.kind !== "started") throw new Error("expected both children")
    store.mutate(local.task_id, (record) => ({ ...record, nickname: "beta" }))
    const before = manager.get(foreign.task_id)
    expect((await runTaskSend(manager, { to: "beta", message: "own worker" }, "local")).details)
      .toMatchObject({ kind: "steered", task_id: local.task_id })
    store.mutate(local.task_id, (record) => ({
      ...record,
      awaiting_input: { reason: "resumed_turn_aborted", since: new Date().toISOString() },
    }))
    expect((await runTaskSend(manager, { to: "beta", redispatch: true }, "local")).details)
      .toMatchObject({ kind: "redispatched", task_id: local.task_id })
    expect((await runTaskCancel(manager, { name: "beta" }, "local")).details)
      .toMatchObject({ kind: "cancelled", task_id: local.task_id })
    expect(manager.get(foreign.task_id)).toEqual(before)
  })

  test("a foreign ID cannot shadow a locally scoped canonical name or divert it to a nickname", async () => {
    const { manager, store } = makeManager()
    const foreign = await manager.start(baseSpec({ parent_session_id: "foreign", name: "unrelated" }))
    if (foreign.kind !== "started") throw new Error("expected foreign child")
    const local = await manager.start(baseSpec({ parent_session_id: "local", name: foreign.task_id }))
    const alias = await manager.start(baseSpec({ parent_session_id: "local", name: "alias-worker" }))
    if (local.kind !== "started" || alias.kind !== "started") throw new Error("expected local children")
    store.mutate(alias.task_id, (record) => ({ ...record, nickname: foreign.task_id }))
    expect((await runTaskSend(manager, { to: foreign.task_id, message: "own worker" }, "local")).details)
      .toMatchObject({ kind: "steered", task_id: local.task_id })
    store.mutate(local.task_id, (record) => ({
      ...record,
      awaiting_input: { reason: "resumed_turn_aborted", since: new Date().toISOString() },
    }))
    expect((await runTaskSend(manager, { to: foreign.task_id, redispatch: true }, "local")).details)
      .toMatchObject({ kind: "redispatched", task_id: local.task_id })
    expect((await runTaskCancel(manager, { name: foreign.task_id }, "local")).details)
      .toMatchObject({ kind: "cancelled", task_id: local.task_id })
  })

  test("#given redispatch with a message #when sent #then it is rejected: the persisted prompt is what replays", async () => {
    // given
    const { manager } = spyManager({ kind: "not_found", reason: "unused", suggestion: "unused" })

    // when
    const result = await runTaskSend(
      manager,
      { to: "st_00000009", redispatch: true, message: "different instructions" },
      "lead-session",
    )

    // then
    expect(result.details.kind).toBe("invalid_arguments")
    if (result.details.kind !== "invalid_arguments") throw new Error("expected invalid_arguments")
    expect(result.details.reason).toContain("redispatch")
  })

  test("#given a string recipient that is not a child and no team routing #when sent #then the child not_found result is preserved", async () => {
    const { manager } = spyManager({ kind: "not_found", reason: 'No task found for "ghost".', suggestion: "unused" })

    const result = await runTaskSend(manager, { to: "ghost", message: "hi" }, "p1")

    expect(result.details.kind).toBe("not_found")
  })

  test("#given a cancelled child #when task_send targets it #then it is not continuable", async () => {
    const { manager } = makeManager({})
    const started = await manager.start(baseSpec({ parent_session_id: "p1" }))
    if (started.kind !== "started") throw new Error("expected started")
    await manager.cancelTask(started.task_id, "done")

    const result = await runTaskSend(manager, { to: started.task_id, message: "revive?" }, "p1")

    expect(result.details.kind).toBe("not_continuable")
  })
})

describe("runTaskSend one-shot agent refusal", () => {
  test("#given a running plan-reviewer child #when task_send targets it #then the send is refused with the registry reminder and nothing is delivered", async () => {
    // given
    const inProcess = new FakeRunner()
    const { manager } = makeManager({ inProcess })
    const started = await manager.start(baseSpec({ parent_session_id: "p1", subagent_type: "plan-reviewer" }))
    if (started.kind !== "started") throw new Error("expected started")

    // when
    const result = await runTaskSend(manager, { to: started.task_id, message: "please reconsider" }, "p1")

    // then
    expect(result.details.kind).toBe("one_shot_agent")
    if (result.details.kind !== "one_shot_agent") throw new Error("expected one_shot_agent")
    expect(result.details.task_id).toBe(started.task_id)
    expect(result.details.agent).toBe("plan-reviewer")
    const text = result.content[0]?.type === "text" ? result.content[0].text : ""
    expect(text).toBe(AGENT_INTERACTION_POLICIES["plan-reviewer"].sendDenialReminder)
    expect(text).toContain("<system-reminder>")
    expect(inProcess.handles.get(started.task_id)?.steerCalls).toEqual([])
    expect(inProcess.handles.get(started.task_id)?.followUpCalls).toEqual([])
  })

  test("#given a completed resident plan-reviewer child #when task_send targets it #then the send is refused with the registry reminder and no revive occurs", async () => {
    // given
    const inProcess = new FakeRunner()
    const { manager, store } = makeManager({ inProcess })
    const started = await manager.start(baseSpec({ parent_session_id: "p1", subagent_type: "plan-reviewer" }))
    if (started.kind !== "started") throw new Error("expected started")
    inProcess.handles.get(started.task_id)?.settle({ status: "completed", finalResponse: "review done" })
    await flush()
    expect(store.load(started.task_id)?.status).toBe("completed")

    // when
    const result = await runTaskSend(manager, { to: started.task_id, message: "another round?" }, "p1")

    // then
    expect(result.details.kind).toBe("one_shot_agent")
    const text = result.content[0]?.type === "text" ? result.content[0].text : ""
    expect(text).toBe(AGENT_INTERACTION_POLICIES["plan-reviewer"].sendDenialReminder)
    expect(inProcess.handles.get(started.task_id)?.followUpCalls).toEqual([])
    expect(store.load(started.task_id)?.status).toBe("completed")
  })

  test("#given a completed resident non-plan-reviewer child #when task_send targets it #then it still revives (regression guard)", async () => {
    // given
    const inProcess = new FakeRunner()
    const { manager, store } = makeManager({ inProcess })
    const started = await manager.start(baseSpec({ parent_session_id: "p1", subagent_type: "explore" }))
    if (started.kind !== "started") throw new Error("expected started")
    inProcess.handles.get(started.task_id)?.settle({ status: "completed", finalResponse: "first pass" })
    await flush()
    expect(store.load(started.task_id)?.status).toBe("completed")

    // when
    const result = await runTaskSend(manager, { to: started.task_id, message: "second pass" }, "p1")

    // then
    expect(result.details.kind).toBe("revived")
    expect(inProcess.handles.get(started.task_id)?.followUpCalls).toEqual(["second pass"])
  })
})
