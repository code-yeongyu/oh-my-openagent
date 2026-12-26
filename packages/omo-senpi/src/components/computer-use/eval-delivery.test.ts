import { describe, expect, test } from "bun:test"
import type { ChildEngine } from "@oh-my-opencode/omo-computer-sdk"
import type { ComputerHostContext } from "@oh-my-opencode/senpi-desktop-tool/registration"
import { resolveComputerSettings } from "@oh-my-opencode/senpi-desktop-tool"

import { registerComputerEvalBinding } from "./eval-binding"
import {
  ALLOWING_HOST,
  bindingOf,
  HOST_CONTEXT,
  host,
  neverStopped,
  noConsentFile,
  notDiagnosed,
  scope,
} from "./eval-binding.test-support"
import { createComputerEvalRuntime } from "./eval-engine"

const app = {
  id: "app:1",
  window: { id: "101", app: "Notes", appKey: "Notes" },
  reused: false,
  observation: { generation: 1, cuts: [] },
}

/** The binding over the real runtime and SDK. `onApp` runs once the engine has answered getApp. */
function bound(onApp: () => void, release: () => Promise<void> = async () => {}, signal?: AbortSignal) {
  const sent: string[] = []
  const state = { enabled: true, context: HOST_CONTEXT as ComputerHostContext }
  const engine: ChildEngine = {
    backend: "child",
    pid: 1,
    exited: new Promise(() => {}),
    async request({ method }) {
      sent.push(method)
      if (method !== "apps.get") return null
      onApp()
      return JSON.parse(JSON.stringify(app))
    },
    appInFront: async () => undefined,
    isStopped: async () => false,
    diagnose: notDiagnosed,
    liftStop: neverStopped,
    grantForeground: async () => {},
    userMessage: async () => {},
    releaseDesktop: async () => {},
    close: async () => {},
  }
  const runtime = createComputerEvalRuntime(
    resolveComputerSettings({ enginePath: "/engine" }),
    ALLOWING_HOST,
    async () => engine,
    noConsentFile,
  )
  const h = host()
  registerComputerEvalBinding(
    h,
    { load: async () => runtime },
    () => state.context,
    () => state.enabled,
    async () => ({ release, ...(signal && { signal }) }),
  )
  const current = scope()
  const getApp = { action: "call", chain: [{ method: "getApp", args: ["Notes"] }] }
  return { sent, state, current, call: () => bindingOf(h).dispatch(getApp, current.scope) }
}

describe("an app the binding cannot hand to the kernel", () => {
  test("is given back when computer use was turned off meanwhile", async () => {
    const subject = bound(() => (subject.state.enabled = false))
    await expect(subject.call()).rejects.toThrow("Computer use is off")
    expect(subject.sent).toEqual(["apps.get", "apps.release"])
  })

  test("is given back when the host context changed meanwhile", async () => {
    const subject = bound(() => (subject.state.context = { ...HOST_CONTEXT }))
    await expect(subject.call()).rejects.toThrow("host context changed")
    expect(subject.sent).toEqual(["apps.get", "apps.release"])
  })

  test("is given back when the scope ends while the admission is released", async () => {
    const subject = bound(
      () => {},
      async () => subject.current.turn.controller.abort(new Error("turn over")),
    )
    await expect(subject.call()).rejects.toThrow("turn over")
    expect(subject.sent).toEqual(["apps.get", "apps.release"])
  })

  test("is given back when the admission cannot be released", async () => {
    const subject = bound(
      () => {},
      async () => {
        throw new Error("release failed")
      },
    )
    expect(await subject.call()).toMatchObject({ value: null, failure: { message: "release failed" } })
    expect(subject.sent).toEqual(["apps.get", "apps.release"])
  })
})

test("a host that ends its admission signal with the release does not take the app back", async () => {
  const admitted = new AbortController()
  const subject = bound(
    () => {},
    async () => admitted.abort(new Error("admission over")),
    admitted.signal,
  )
  expect(await subject.call()).toMatchObject({ value: { id: "app:1" } })
  expect(subject.sent).toEqual(["apps.get"])
})

test("a cancel still reaches a call whose admission is released before its result is handed over", async () => {
  const h = host()
  const current = scope()
  let cancelled: boolean | undefined
  const load = async () => ({
    async dispatch(
      _id: string,
      _input: unknown,
      signal: AbortSignal,
      _lifetimes: unknown,
      accept: () => Promise<void>,
    ) {
      await accept()
      current.turn.controller.abort(new Error("turn over"))
      cancelled = signal.aborted
    },
  })
  registerComputerEvalBinding(
    h,
    { load },
    () => HOST_CONTEXT,
    () => true,
    async () => ({ release: async () => {} }),
  )
  await bindingOf(h).dispatch({}, current.scope)
  expect(cancelled).toBe(true)
})
