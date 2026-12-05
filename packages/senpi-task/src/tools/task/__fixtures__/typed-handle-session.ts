import { mkdirSync } from "node:fs"
import { join } from "node:path"
import { loadSenpiBarrel } from "../../../lazy/senpi-barrel"

import { createTaskManager } from "../../../manager/manager"
import { adaptInProcessHandle } from "../../../manager/child-handle"
import type { ManagedChildHandle, ManagedRunner } from "../../../manager"
import { settings, tempProject } from "../../../manager/__fixtures__/manager-fakes"
import { InProcessRunner } from "../../../runners/in-process"
import { createTaskRecordStore } from "../../../store"
import { buildTaskExecute } from "../execute"
import { makeDeps } from "./task-tool-fakes"
import { ownedTaskState } from "../../../store/__fixtures__/owned-task-state"

// Restored real sessions are deterministic: no prompt, provider, or model network call is made.
// `startAfterReport` holds the runner's start until the task tool has returned, which is the
// slow-start path the manager reports as `starting` after its start-report window.
export async function realSessionHandle(options: { startAfterReport?: boolean } = {}) {
  const reported = Promise.withResolvers<void>()
  // Subscribed before the tool runs: the tool may report `starting` before the runner's start
  // has registered the child handle, so the handle is read from this signal, never from `handles`.
  const registered = Promise.withResolvers<ManagedChildHandle>()
  const { ModelRuntime, SessionManager, createAgentSession } = await loadSenpiBarrel()
  const project = tempProject()
  const agentDir = join(project, "isolated-agent")
  mkdirSync(agentDir)
  const store = createTaskRecordStore(ownedTaskState(project))
  const handles: ManagedChildHandle[] = []
  const transcripts: Array<{ path: string; before: string }> = []
  const runner = new InProcessRunner({
    createSession: async (options) => {
      const { session } = await createAgentSession({
        ...options,
        modelRuntime: ModelRuntime.createSync({ agentDir, allowModelNetwork: false, refreshOnCreate: false }),
      })
      return session
    },
  })
  const startRestored: ManagedRunner["start"] = async (spec) => {
    if (options.startAfterReport === true) await reported.promise
    const sessionDir = join(store.stateDir, "children", spec.taskId, "sessions")
    const sessionManager = SessionManager.create(project, sessionDir)
    sessionManager.appendMessage({ role: "user", content: "fixture", timestamp: 1000 })
    sessionManager.appendMessage({
      role: "assistant",
      content: [{ type: "text", text: "TYPED_HANDLE_SESSION_SENTINEL" }],
      api: "openai-completions",
      provider: "fixture",
      model: "fixture",
      stopReason: "stop",
      timestamp: 1001,
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    })
    const path = sessionManager.getSessionFile()
    if (!path) throw new Error("fixture transcript missing")
    transcripts.push({
      path,
      before: JSON.stringify((await sessionManager.getEntries()).filter((entry) => entry.type === "message")),
    })
    const handle = adaptInProcessHandle(await runner.resume({ ...spec, sessionDir, agentDir, model: undefined }, path))
    handles.push(handle)
    registered.resolve(handle)
    return handle
  }
  const restoredRunner: ManagedRunner = {
    start: async (spec) => {
      try {
        return await startRestored(spec)
      } catch (error) {
        registered.reject(error)
        throw error
      }
    },
  }
  const manager = createTaskManager({
    store,
    runners: { "in-process": restoredRunner, process: restoredRunner },
    cwd: project,
    config: settings(),
    planner: () => ({ kind: "resolved", plan: { model: "fixture/model" } }),
  })
  try {
    const response = await buildTaskExecute(makeDeps(manager))(
      "real-session",
      {
        prompt: "Never replay this prompt",
        category: "quick",
        run_in_background: true,
      },
      undefined,
      undefined,
      { cwd: project, sessionManager: { getSessionId: () => "fixture-parent" } },
    )
    reported.resolve()
    const handle = await registrationOf(registered.promise)
    return {
      response,
      record: store.load(response.details.task_id),
      sessionText: handle.lastAssistantText(),
      transcriptMessages: await Promise.all(
        transcripts.map(async ({ path, before }) => {
          const entries = await SessionManager.open(path).getEntries()
          return {
            before,
            after: JSON.stringify(entries.filter((entry) => entry.type === "message")),
            entryTypes: entries.map((entry) => entry.type),
          }
        }),
      ),
      isolatedAgentDir: agentDir,
      providerCalls: 0,
    }
  } finally {
    for (const handle of handles) {
      manager.forget(handle.task_id, { path: "end" })
      await handle.abort()
      await handle.dispose()
    }
  }
}

const REGISTRATION_DEADLINE_MS = 4_000

async function registrationOf(registered: Promise<ManagedChildHandle>): Promise<ManagedChildHandle> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () =>
        reject(
          new Error(
            `waited ${REGISTRATION_DEADLINE_MS} ms for the restored child handle to register after the task tool returned; it never did`,
          ),
        ),
      REGISTRATION_DEADLINE_MS,
    )
  })
  try {
    return await Promise.race([registered, deadline])
  } finally {
    clearTimeout(timer)
  }
}
