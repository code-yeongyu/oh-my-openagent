import { describe, expect, test } from "bun:test"

import type { ChildScopedModel } from "../../child-model-scope"
import { RunnerError } from "../in-process/runner-error"
import { openTaskHostSession } from "./open-session"
import type { HostSessionCommand } from "./session-client-contract"

// A host session child under task.allowedProviders gets its model scope on every open, a reattach included, and the
// open fails closed unless the host then reports exactly that scope.

const SCOPE = [
  { model: { provider: "opencodex", id: "gpt-6" } },
  { model: { provider: "opencodex", id: "mini" } },
] as unknown as readonly ChildScopedModel[]

const spec = { task_id: "st_scope", cwd: "/tmp/project", state_dir: "/tmp/state", prompt: "work", scopedModels: SCOPE }

function host(
  options: { readonly attached?: boolean; readonly holdsScope?: boolean; readonly canSend?: boolean } = {},
) {
  const sent: HostSessionCommand[] = []
  let held: readonly unknown[] = []
  let closes = 0
  const client = {
    open: () =>
      Promise.resolve({
        sessionId: "sess-1",
        attached: options.attached ?? false,
        instanceId: "i-1",
        engineVersion: "v",
      }),
    getState: () => Promise.resolve({ sessionId: "sess-1", scopedModels: held }),
    ...(options.canSend === false
      ? {}
      : {
          send: (command: HostSessionCommand) => {
            sent.push(command)
            if (command.type === "set_scoped_models" && options.holdsScope !== false) held = command.models
            return Promise.resolve()
          },
        }),
    close: () => {
      closes += 1
      return Promise.resolve()
    },
  }
  return { client, sent, closes: () => closes }
}

function refusal(error: unknown): { readonly kind?: string; readonly cause?: string } {
  if (!RunnerError.is(error)) return {}
  const cause = error.failure.cause
  return { kind: error.failure.kind, ...(cause instanceof Error ? { cause: cause.name } : {}) }
}

describe("openTaskHostSession under task.allowedProviders", () => {
  test.each([
    { open: "a fresh open", attached: false },
    { open: "a reattach", attached: true },
  ])("#given $open #when the session opens #then the host holds the child's scope", async ({ attached }) => {
    // given
    const fake = host({ attached })

    // when
    await openTaskHostSession({ client: fake.client, spec, sessionPath: "/tmp/session.jsonl" })

    // then
    expect(fake.sent).toEqual([{ type: "set_scoped_models", models: [...SCOPE] }])
    expect(fake.closes()).toBe(0)
  })

  test.each([
    { name: "keeps no scope", options: { holdsScope: false } },
    { name: "cannot be sent a scope", options: { canSend: false } },
  ])(
    "#given a host session that $name #when it opens #then the open fails closed and the session is closed",
    async ({ options }) => {
      // given
      const fake = host(options)

      // when
      const error = await openTaskHostSession({ client: fake.client, spec, sessionPath: "/tmp/session.jsonl" }).catch(
        (caught: unknown) => caught,
      )

      // then
      expect(refusal(error)).toEqual({ kind: "model_unavailable", cause: "ChildModelScopeNotAppliedError" })
      expect(fake.closes()).toBe(1)
    },
  )

  test("#given no scope #when the session opens #then nothing is sent", async () => {
    // given
    const fake = host()

    // when
    await openTaskHostSession({
      client: fake.client,
      spec: { ...spec, scopedModels: undefined },
      sessionPath: "/tmp/session.jsonl",
    })

    // then
    expect(fake.sent).toEqual([])
  })
})
