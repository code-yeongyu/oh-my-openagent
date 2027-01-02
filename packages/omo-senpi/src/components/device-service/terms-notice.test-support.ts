import { onTestFinished } from "bun:test"
import { fakeApi, grant, memorySecrets, privateKeys } from "@oh-my-opencode/account-core/test-support"

import { FakeExtensionAPI } from "../../../test-support/fake-extension-api"
import type { StartupWork } from "../../extension/startup-deferral"
import { createDeviceServiceComponent } from "./index"
import type { TermsDialog } from "./terms-dialog"

export const terms = {
  mustAsk: true,
  accountEmail: "sam@example.org",
  currentVersion: "2026-12-30",
  acceptedVersion: "2026-02-01",
  summary: "Stand-in summary line one.\nStand-in summary line two.",
  termsUrl: "https://omo.dev/terms",
  privacyUrl: "https://omo.dev/privacy",
}
export const accepted = {
  ...terms,
  mustAsk: false,
  acceptedVersion: terms.currentVersion,
}

export const accept = ["\x1b[B", "\r"]
/** The limit each test runs under (bun test --timeout 20000). */
const TEST_LIMIT_MS = 20_000
/** A number moves the clock by that many milliseconds before the next key. */
export type Keys = readonly (string | number)[] | (() => Promise<readonly (string | number)[]>)
type Factory = Parameters<TermsDialog["ui"]["custom"]>[0]
type Component = Awaited<ReturnType<Factory>>

export async function harness(
  respond: (request: Request) => Response | Promise<Response> = () => Response.json(terms),
  options: {
    signedOut?: boolean
    env?: NodeJS.ProcessEnv
    worker?: boolean
    sessionContext?: Record<string, string>
    early?: readonly string[]
    /** Milliseconds the clock moves before each key; deliberate presses by default. */
    gap?: number
    focus?: () => unknown
    /** The request budget. By default the test's own limit, so no answer is cut off on a slow machine. */
    requestTimeoutMs?: number
  } = {},
) {
  onTestFinished(() => {
    Reflect.deleteProperty(globalThis, Symbol.for("omo.account.terms-notice"))
  })
  const calls: {
    method: string
    path: string
    auth: string | null
    body: string
  }[] = []
  const questions: string[] = []
  const editor = { text: "", idle: true }
  const closed: boolean[] = []
  const checked = Promise.withResolvers<undefined>()
  const mounted = Promise.withResolvers<Component>()
  const notices: string[] = []
  const api = fakeApi(async (req) => {
    calls.push({
      method: req.method,
      path: new URL(req.url).pathname,
      auth: req.headers.get("authorization"),
      body: await req.text(),
    })
    return respond(req)
  })
  const store = memorySecrets().store(api)
  if (!options.signedOut) await store.write({ ...grant, ...privateKeys })
  const deferred: StartupWork[] = []
  const clock = { now: 0 }
  const gap = options.gap ?? 500
  function register() {
    const pi = Object.assign(new FakeExtensionAPI(), {
      sessionKind: options.worker ? ("worker" as const) : ("interactive" as const),
      sessionContext: options.sessionContext,
    })
    createDeviceServiceComponent({
      env: { ...options.env, OMO_SERVICE_API_URL: api },
      credentialStore: store,
      tidySignIn: async () => undefined,
      termsTiming: {
        now: () => clock.now,
        requestTimeoutMs: options.requestTimeoutMs ?? TEST_LIMIT_MS,
        focusPollMs: 5,
      },
    }).register(pi, {
      config: pi,
      logger: {
        info() {},
        warn: (message) => notices.push(message),
        error: (message) => notices.push(message),
      },
      deferStartupWork: (_label, work) => deferred.push(work),
    })
    return pi
  }
  const pi = register()
  const start = (keys: Keys = ["\r"], context = {}, payload = {}, host = pi) =>
    host.dispatch(
      "session_start",
      { reason: "startup", ...payload },
      {
        mode: "tui",
        hasUI: true,
        isIdle: () => {
          checked.resolve(undefined)
          return editor.idle
        },
        ui: {
          getEditorText: () => editor.text,
          setEditorText: (text: string) => {
            editor.text = text
          },
          pasteToEditor: (text: string) => {
            editor.text += text
          },
          async custom(factory: Factory) {
            const finished = Promise.withResolvers<undefined>()
            let component: Component | undefined
            let over = false
            const tui = options.focus
              ? { requestRender() {}, getFocusedComponent: options.focus }
              : { requestRender() {} }
            component = await factory(tui, { fg: (_color, text) => text }, {}, () => {
              over = true
              if (!component) editor.text = ""
              closed.push(true)
              component?.dispose()
              finished.resolve(undefined)
            })
            if (over) return finished.promise
            for (const key of options.early ?? []) component.handleInput(key)
            questions.push(component.render(60).join("\n"))
            mounted.resolve(component)
            for (const key of typeof keys === "function" ? await keys() : keys) {
              if (typeof key === "number") {
                clock.now += key
                continue
              }
              clock.now += gap
              component.handleInput(key)
              component.render(60)
            }
            return finished.promise
          },
          notify: (message: string) => notices.push(message),
        },
        ...context,
      },
    )
  // Runs every deferred start to its end: the check, the question, the answer and the notice. Work that a start
  // defers while an earlier one runs is run too, so "nothing happened" is read only after everything finished.
  const flush = async () => {
    for (let work = deferred.shift(); work !== undefined; work = deferred.shift()) await work()
  }
  return {
    calls,
    questions,
    notices,
    store,
    pi,
    register,
    start,
    flush,
    editor,
    closed,
    clock,
    checked: checked.promise,
    mounted: mounted.promise,
  }
}
