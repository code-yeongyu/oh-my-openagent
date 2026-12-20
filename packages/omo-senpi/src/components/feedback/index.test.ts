import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { FakeExtensionAPI } from "../../../test-support/fake-extension-api"
import { reachableAfterCollection } from "../../../test-support/retention"
import { grant, memorySecrets, privateKeys } from "@oh-my-opencode/account-core/test-support"
import { type CredentialStore, KeychainLockedError } from "@oh-my-opencode/account-core/keystore"
import type { SenpiExtensionAPI } from "../../extension/types"
import type { FeedbackDraft } from "./draft"
import {
  createFeedbackComponent,
  FEEDBACK_PREPARE_RPC_METHOD,
  FEEDBACK_SUBMIT_RPC_METHOD,
  type FeedbackComponentOptions,
} from "./index"
import { noticeFor } from "./runtime"
import { expectUserOnly } from "./report-file.test-support"

type Handler = (data: unknown) => unknown | Promise<unknown>

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function host(options: {
  withRedactor: boolean
  extraEnv?: Record<string, string>
  noStateDir?: boolean
  response?: () => Response | Promise<Response>
  credentialStore?: CredentialStore
  stateDir?: string
  component?: Partial<FeedbackComponentOptions>
}) {
  const pi = new FakeExtensionAPI()
  const handlers = new Map<string, Handler>()
  const api = pi as unknown as SenpiExtensionAPI
  Object.assign(api, {
    rpc: { emit: () => undefined, handle: (name: string, handler: Handler) => handlers.set(name, handler) },
    ...(options.withRedactor
      ? {
          redactForUpload: (text: string) => {
            let n = 0
            const out = text.replace(/sk-[A-Za-z0-9]{10,}/g, () => {
              n++
              return "<redacted>"
            })
            return { text: out, counts: { credential: n } }
          },
        }
      : {}),
  })
  const stateDir = options.stateDir ?? mkdtempSync(join(tmpdir(), "omo-feedback-component-"))
  if (options.stateDir === undefined) dirs.push(stateDir)
  const homeDir = mkdtempSync(join(tmpdir(), "omo-feedback-home-"))
  dirs.push(homeDir)
  const sent: string[] = []
  const requests: RequestInit[] = []
  const store = options.credentialStore ?? memorySecrets().store("https://api.omo.dev")
  const component = createFeedbackComponent({
    credentialStore: store,
    env: { HOME: homeDir, OMO_CODING_AGENT_DIR: join(stateDir, "agent"), DO_NOT_TRACK: "1", ...options.extraEnv },
    ...(options.noStateDir === true ? {} : { stateDir }),
    omoVersion: "5.1.36",
    senpiVersion: "2026.10.18-1",
    channel: "beta",
    transport: async (_url, init) => {
      sent.push(String(init.body))
      requests.push(init)
      if (options.response !== undefined) return options.response()
      return new Response(JSON.stringify({ id: "rpt_9" }), { status: 201 })
    },
    ...options.component,
  })
  return { pi, api, handlers, component, sent, requests, stateDir, homeDir, store }
}

const sessionCtx = {
  cwd: "/tmp/project",
  model: { provider: "anthropic", id: "claude-opus-5-5" },
  sessionManager: {
    getSessionId: () => "ses_1",
    getBranch: async () => [
      {
        type: "message",
        timestamp: "2026-10-19T02:00:00.000Z",
        message: { role: "user", content: [{ type: "text", text: "deploy with key sk-abcdefghijkl" }] },
      },
      { type: "custom", customType: "omo-memory", data: { note: "private memory note" } },
    ],
  },
}

describe("feedback component", () => {
  test.each(["description", "identity", "environment", "session", "logs", "crash", "config", undefined, "unknown"])(
    "#given a secret refusal naming %j #when submitted over RPC #then the runtime preserves the validated section",
    async (sectionId) => {
      const { api, handlers, component } = host({
        withRedactor: true,
        response: () => Response.json({ error: { code: "secret_detected", detail: { sectionId } } }, { status: 400 }),
      })
      await component.register(api, { logger: console, config: { getFlag: () => undefined } })
      const draft = (await handlers.get(FEEDBACK_PREPARE_RPC_METHOD)?.({})) as FeedbackDraft
      const result = await handlers.get(FEEDBACK_SUBMIT_RPC_METHOD)?.({
        draftId: draft.draftId,
        description: "synthetic",
      })
      const valid = sectionId !== undefined && sectionId !== "unknown"
      expect(result).toEqual({ kind: "refused", reason: "secret-detected", ...(valid ? { sectionId } : {}) })
    },
  )

  test("#given no usable OS credential store #when /bug sends #then anonymous reporting remains available", async () => {
    const { pi, api, component, requests } = host({
      withRedactor: true,
      credentialStore: {
        read: async () => {
          throw new KeychainLockedError("locked")
        },
        readAuthoritative: async () => {
          throw new KeychainLockedError("locked")
        },
        write: async () => {
          throw new Error("must not write")
        },
        clear: async () => {
          throw new Error("must not clear")
        },
      },
    })
    await component.register(api, { logger: console, config: { getFlag: () => undefined } })
    const ctx = {
      ...sessionCtx,
      ui: { input: async () => undefined, select: async () => "Send report", notify: () => undefined },
    }
    const command = pi.commands.find((entry) => entry.name === "bug")
    await (command?.options.handler as (args: string, ctx: unknown) => Promise<void>)("it broke", ctx)
    expect(requests).toHaveLength(1)
    expect(new Headers(requests[0]?.headers).has("authorization")).toBe(false)
  })
  test("#given stored CLI sign-in credentials #when /bug sends #then the request carries the current token outside the body", async () => {
    const { pi, api, component, requests, sent, store } = host({ withRedactor: true })
    await store.write({ ...grant, ...privateKeys })
    await component.register(api, { logger: console, config: { getFlag: () => undefined } })
    const ctx = {
      ...sessionCtx,
      ui: { input: async () => undefined, select: async () => "Send report", notify: () => undefined },
    }
    const command = pi.commands.find((entry) => entry.name === "bug")
    await (command?.options.handler as (args: string, ctx: unknown) => Promise<void>)("it broke", ctx)
    expect(new Headers(requests[0]?.headers).get("authorization")).toBe("Bearer synthetic-access-token")
    expect(sent[0]).not.toContain("synthetic-access-token")
  })

  test.each(["expired", "uncertain"] as const)(
    "#given a stored sign-in that is %s #when /bug sends #then the report goes anonymously with a warning and no refresh is attempted",
    async (state) => {
      const refreshes: string[] = []
      using intake = Bun.serve({
        port: 0,
        fetch: (request) => {
          refreshes.push(new URL(request.url).pathname)
          return Response.json(
            { error: { code: "rate_limited", message: "synthetic", retryable: true, requestId: "req_refresh" } },
            { status: 429 },
          )
        },
      })
      const { pi, api, component, requests, store } = host({
        withRedactor: true,
        extraEnv: { OMO_SERVICE_API_URL: `http://127.0.0.1:${intake.port}` },
      })
      const credentials =
        state === "expired"
          ? { ...grant, ...privateKeys, accessTokenExpiresAt: "2000-01-01T00:00:00.000Z" }
          : { ...grant, ...privateKeys, refreshState: "uncertain" as const }
      await store.write(credentials)
      const stored = await store.read()
      expect(stored).toMatchObject(credentials)
      expect(typeof stored?.credentialGeneration).toBe("string")
      await component.register(api, { logger: console, config: { getFlag: () => undefined } })
      const levels: (string | undefined)[] = []
      const ctx = {
        ...sessionCtx,
        ui: {
          input: async () => undefined,
          select: async () => "Send report",
          notify: (_message: string, level?: string) => levels.push(level),
        },
      }
      const command = pi.commands.find((entry) => entry.name === "bug")
      await (command?.options.handler as (args: string, ctx: unknown) => Promise<void>)("it broke", ctx)
      expect(requests).toHaveLength(1)
      expect(new Headers(requests[0]?.headers).has("authorization")).toBe(false)
      expect(levels).toEqual(["warning", "info"])
      expect(refreshes).toEqual([])
      expect(await store.read()).toEqual(stored)
    },
  )

  test.each([401, 403, 503, "network"] as const)(
    "#given a %s failure #when /bug sends #then authentication and network actions stay distinct",
    async (failure) => {
      const { pi, api, component, stateDir, requests, sent, store } = host({
        withRedactor: true,
        response: async () => {
          if (failure === "network") throw new Error("connection refused")
          return Response.json(
            { error: { code: failure === 503 ? "reports_disabled" : "unauthorized" } },
            { status: failure },
          )
        },
      })
      await component.register(api, { logger: console, config: { getFlag: () => undefined } })
      const notices: string[] = []
      const ctx = {
        ...sessionCtx,
        ui: {
          input: async () => undefined,
          select: async () => "Send report",
          notify: (message: string) => notices.push(message),
        },
      }
      const command = pi.commands.find((entry) => entry.name === "bug")
      await (command?.options.handler as (args: string, ctx: unknown) => Promise<void>)("it broke", ctx)
      const message = notices.at(-1) ?? ""
      expect(message).toContain(failure === "network" ? "connection" : failure === 503 ? "Anonymous" : "omo login")
      const key = new Headers(requests[0]?.headers).get("idempotency-key")
      expect(message).toContain(`/bug retry ${key}`)
      const path = join(stateDir, "feedback", `${key}.json`)
      expectUserOnly(path, stateDir)
      expect(await Bun.file(path).text()).not.toContain("sk-abcdefghijkl")
      const next = host({ withRedactor: true, stateDir, credentialStore: store })
      await next.component.register(next.api, { logger: console, config: { getFlag: () => undefined } })
      const retry = next.pi.commands.find((entry) => entry.name === "bug")
      await (retry?.options.handler as (args: string, ctx: unknown) => Promise<void>)(`retry ${key}`, ctx)
      expect(next.sent).toEqual(sent)
      expect(new Headers(next.requests[0]?.headers).get("idempotency-key")).toBe(key)
      expect(existsSync(path)).toBe(false)
    },
  )

  test("#given an intake contract rejection #when /bug sends #then it shows the safe code and request identifier rather than a connection failure", async () => {
    const { pi, api, component } = host({
      withRedactor: true,
      response: () =>
        Response.json(
          { error: { code: "invalid_request", requestId: "req_contract_1", message: "private server detail" } },
          { status: 400 },
        ),
    })
    const diagnostics: unknown[] = []
    await component.register(api, {
      logger: { ...console, warn: (message, details) => diagnostics.push({ message, details }) },
      config: { getFlag: () => undefined },
    })
    const notices: string[] = []
    const ctx = {
      ...sessionCtx,
      ui: {
        input: async () => undefined,
        select: async () => "Send report",
        notify: (message: string) => notices.push(message),
      },
    }
    const command = pi.commands.find((entry) => entry.name === "bug")
    await (command?.options.handler as (args: string, ctx: unknown) => Promise<void>)("it broke", ctx)
    expect(notices).toEqual([
      "The report was rejected by the service (invalid_request). Request ID: req_contract_1. Update OmO and try again.",
    ])
    expect(diagnostics).toEqual([
      { message: "feedback.report_rejected", details: { code: "invalid_request", requestId: "req_contract_1" } },
    ])
  })
  test("#given a host without the upload redactor #when the desktop asks for a draft #then it is told feedback is unavailable instead of sending unredacted text", async () => {
    const { api, handlers, component } = host({ withRedactor: false })
    await component.register(api, { logger: console, config: { getFlag: () => undefined } })

    const answer = await handlers.get(FEEDBACK_PREPARE_RPC_METHOD)?.({})

    expect(answer).toMatchObject({ kind: "unavailable" })
  })

  test("#given a session with a key in it and a memory entry #when the desktop prepares and submits #then one report is sent with the key removed, the desktop's logs included and no memory", async () => {
    const { pi, api, handlers, component, sent } = host({ withRedactor: true })
    await component.register(api, { logger: console, config: { getFlag: () => undefined } })
    await pi.dispatch("session_start", {}, sessionCtx)

    const draft = (await handlers.get(FEEDBACK_PREPARE_RPC_METHOD)?.({
      accessToken: "at_1",
      sections: [{ id: "logs", text: "desktop-main: renderer crashed, token sk-zzzzzzzzzzzz" }],
    })) as { draftId: string; sections: { id: string; text: string }[] }
    const result = await handlers.get(FEEDBACK_SUBMIT_RPC_METHOD)?.({
      draftId: draft.draftId,
      kind: "bug",
      description: "it froze",
      accessToken: "at_1",
    })

    expect(result).toEqual({ kind: "sent", reportId: "rpt_9" })
    expect(sent).toHaveLength(1)
    const body = sent[0] ?? ""
    expect(body).not.toContain("sk-abcdefghijkl")
    expect(body).not.toContain("sk-zzzzzzzzzzzz")
    expect(body).not.toContain("private memory note")
    const ids = JSON.parse(body).sections.map((section: { id: string }) => section.id)
    expect(ids).toEqual(expect.arrayContaining(["description", "identity", "environment", "session", "logs", "config"]))
    expect(body).toContain("renderer crashed")
  })

  test("#given the feedback sidecar fails to load #when the desktop prepares and the user runs /bug #then both get a clear error naming the missing artifact instead of a crash", async () => {
    const pi = new FakeExtensionAPI()
    const handlers = new Map<string, Handler>()
    const api = pi as unknown as SenpiExtensionAPI
    Object.assign(api, {
      rpc: { emit: () => undefined, handle: (name: string, handler: Handler) => handlers.set(name, handler) },
      redactForUpload: (text: string) => ({ text, counts: {} }),
    })
    const component = createFeedbackComponent({
      env: { DO_NOT_TRACK: "1" },
      omoVersion: "5.1.36",
      senpiVersion: "2026.10.18-1",
      loadRuntime: () => Promise.reject(new Error("Cannot find module '#omo-feedback-runtime'")),
    })
    await component.register(api, { logger: console, config: { getFlag: () => undefined } })
    const notices: { message: string; type?: string }[] = []
    const ctx = {
      ...sessionCtx,
      ui: {
        input: async () => "x",
        select: async () => "Send report",
        notify: (message: string, type?: string) => notices.push({ message, type }),
      },
    }

    await expect(Promise.resolve(handlers.get(FEEDBACK_PREPARE_RPC_METHOD)?.({}))).rejects.toThrow(
      "extensions/omo-feedback.js",
    )
    await (
      pi.commands.find((entry) => entry.name === "bug")?.options.handler as (
        args: string,
        ctx: unknown,
      ) => Promise<void>
    )("it broke", ctx)

    expect(notices).toHaveLength(1)
    expect(notices[0]?.type).toBe("error")
    expect(notices[0]?.message).toContain("Cannot find module '#omo-feedback-runtime'")
  })

  test("#given a draft that was already submitted #when it is submitted again #then nothing more is sent", async () => {
    const { pi, api, handlers, component, sent } = host({ withRedactor: true })
    await component.register(api, { logger: console, config: { getFlag: () => undefined } })
    await pi.dispatch("session_start", {}, sessionCtx)
    const draft = (await handlers.get(FEEDBACK_PREPARE_RPC_METHOD)?.({})) as { draftId: string }

    await handlers.get(FEEDBACK_SUBMIT_RPC_METHOD)?.({ draftId: draft.draftId, description: "a" })
    const second = await handlers.get(FEEDBACK_SUBMIT_RPC_METHOD)?.({ draftId: draft.draftId, description: "a" })

    expect(sent).toHaveLength(1)
    expect(second).toEqual({ kind: "refused", reason: "unavailable" })
  })

  test("#given the TUI #when the user runs /feedback with a description and chooses Send #then the same core sends one report and the user sees the report id", async () => {
    const { pi, api, component, sent } = host({ withRedactor: true })
    await component.register(api, { logger: console, config: { getFlag: () => undefined } })
    const notices: string[] = []
    const ctx = {
      ...sessionCtx,
      ui: {
        input: async () => undefined,
        select: async () => "Send report",
        notify: (message: string) => notices.push(message),
      },
    }

    const command = pi.commands.find((entry) => entry.name === "feedback")
    await (command?.options.handler as (args: string, ctx: unknown) => Promise<void>)("the answer stopped", ctx)

    expect(sent).toHaveLength(1)
    expect(JSON.parse(sent[0] ?? "{}").sections[0]).toEqual({ id: "description", text: "the answer stopped" })
    expect(notices.at(-1)).toContain("rpt_9")
  })

  test("#given uploads are off and a custom agent dir #when a report is saved #then the file lands under that agent dir, never under HOME", async () => {
    const { pi, api, handlers, component, stateDir, homeDir } = host({
      withRedactor: true,
      extraEnv: { OMO_DISABLE_FEEDBACK: "1" },
      noStateDir: true,
    })
    await component.register(api, { logger: console, config: { getFlag: () => undefined } })
    await pi.dispatch("session_start", {}, sessionCtx)
    const draft = (await handlers.get(FEEDBACK_PREPARE_RPC_METHOD)?.({})) as { draftId: string }

    const result = (await handlers.get(FEEDBACK_SUBMIT_RPC_METHOD)?.({ draftId: draft.draftId, description: "x" })) as {
      kind: string
      path: string
    }

    expect(result.kind).toBe("saved")
    expect(result.path.startsWith(join(stateDir, "agent"))).toBe(true)
    expect(existsSync(join(homeDir, ".omo"))).toBe(false)
    expectUserOnly(result.path, join(stateDir, "agent"))
    expect(noticeFor((await handlers.get(FEEDBACK_PREPARE_RPC_METHOD)?.({})) as FeedbackDraft)).not.toContain("logs")
  })

  test("#given recent engine log lines #when a report is prepared #then a logs section carries them and the TUI notice names logs", async () => {
    const { pi, api, handlers, component, stateDir } = host({ withRedactor: true })
    const logs = join(stateDir, "agent", "logs")
    mkdirSync(logs, { recursive: true })
    writeFileSync(
      join(logs, "session.log"),
      `${JSON.stringify({ ts: new Date().toISOString(), level: "error", event: "turn_failed" })}\n`,
    )
    await component.register(api, { logger: console, config: { getFlag: () => undefined } })
    await pi.dispatch("session_start", {}, sessionCtx)

    const draft = (await handlers.get(FEEDBACK_PREPARE_RPC_METHOD)?.({})) as {
      sections: { id: string; text: string }[]
    }

    expect(draft.sections.find((section) => section.id === "logs")?.text).toContain("turn_failed")
    expect(noticeFor(draft as unknown as FeedbackDraft)).toContain("recent logs")
    expect(readdirSync(logs)).toEqual(["session.log"])
  })

  test("#given a desktop client sends free text as an identity section #when the report is prepared #then that text is not trusted: it is either dropped or redacted, never sent verbatim", async () => {
    const { pi, api, handlers, component } = host({ withRedactor: true })
    await component.register(api, { logger: console, config: { getFlag: () => undefined } })
    await pi.dispatch("session_start", {}, sessionCtx)

    const draft = (await handlers.get(FEEDBACK_PREPARE_RPC_METHOD)?.({
      sections: [{ id: "identity", text: "note sk-abcdefghijklmnop" }],
    })) as { sections: { id: string; text: string }[] }

    expect(JSON.stringify(draft)).not.toContain("sk-abcdefghijklmnop")
  })

  test("#given structured identity fields from the desktop #when the report is prepared #then the engine renders them, keeps the email, redacts free-text fields and drops malformed ids", async () => {
    const { pi, api, handlers, component } = host({ withRedactor: true })
    await component.register(api, { logger: console, config: { getFlag: () => undefined } })
    await pi.dispatch("session_start", {}, sessionCtx)

    const draft = (await handlers.get(FEEDBACK_PREPARE_RPC_METHOD)?.({
      identity: {
        accountId: "acc_1",
        userId: "usr 1\ninjected",
        email: "dana@example.com",
        displayName: "Dana sk-abcdefghijklmnop",
        plan: "pro",
        deviceId: "dev_1",
        deviceName: "Dana's Mac",
      },
    })) as { sections: { id: string; text: string }[] }

    const identity = draft.sections.find((section) => section.id === "identity")?.text ?? ""
    expect(identity).toContain("acc_1")
    expect(identity).toContain("dana@example.com")
    expect(identity).toContain("Dana's Mac")
    expect(identity).not.toContain("sk-abcdefghijklmnop")
    expect(identity).not.toContain("injected")
  })

  test("#given two sessions started on one host and the first shut down #when the desktop prepares for a named session #then that session's transcript is used and a shut-down session is never read", async () => {
    const { pi, api, handlers, component } = host({ withRedactor: true })
    await component.register(api, { logger: console, config: { getFlag: () => undefined } })
    const sessionFor = (id: string, text: string, disposed: { value: boolean }) => ({
      cwd: "/tmp/project",
      sessionManager: {
        getSessionId: () => id,
        getBranch: async () => {
          if (disposed.value) throw new Error(`session ${id} was disposed`)
          return [
            {
              type: "message",
              timestamp: "2026-10-19T02:00:00.000Z",
              message: { role: "user", content: [{ type: "text", text }] },
            },
          ]
        },
      },
    })
    const aDisposed = { value: false }
    const a = sessionFor("ses_a", "message from A", aDisposed)
    const b = sessionFor("ses_b", "message from B", { value: false })
    await pi.dispatch("session_start", {}, a)
    await pi.dispatch("session_start", {}, b)

    const forA = (await handlers.get(FEEDBACK_PREPARE_RPC_METHOD)?.({ sessionId: "ses_a" })) as {
      sections: { id: string; text: string }[]
    }
    expect(forA.sections.find((section) => section.id === "session")?.text).toContain("message from A")

    await pi.dispatch("session_shutdown", {}, a)
    aDisposed.value = true
    const afterShutdown = (await handlers.get(FEEDBACK_PREPARE_RPC_METHOD)?.({ sessionId: "ses_a" })) as {
      sections: { id: string; text: string }[]
    }
    expect(afterShutdown.sections.find((section) => section.id === "session")).toBeUndefined()
  })

  test("#given a send that failed because the service was unavailable #when the user tries again with the same draft #then it is sent", async () => {
    const pi = new FakeExtensionAPI()
    const handlers = new Map<string, Handler>()
    const api = pi as unknown as SenpiExtensionAPI
    Object.assign(api, {
      rpc: { emit: () => undefined, handle: (name: string, handler: Handler) => handlers.set(name, handler) },
      redactForUpload: (text: string) => ({ text, counts: {} }),
    })
    const stateDir = mkdtempSync(join(tmpdir(), "omo-feedback-retry-"))
    dirs.push(stateDir)
    let calls = 0
    const component = createFeedbackComponent({
      env: { OMO_CODING_AGENT_DIR: join(stateDir, "agent"), DO_NOT_TRACK: "1" },
      stateDir,
      transport: async () => {
        calls++
        return calls === 1
          ? new Response("{}", { status: 503 })
          : new Response(JSON.stringify({ id: "rpt_retry" }), { status: 201 })
      },
    })
    await component.register(api, { logger: console, config: { getFlag: () => undefined } })
    const draft = (await handlers.get(FEEDBACK_PREPARE_RPC_METHOD)?.({})) as { draftId: string }

    const first = await handlers.get(FEEDBACK_SUBMIT_RPC_METHOD)?.({ draftId: draft.draftId, description: "x" })
    const second = await handlers.get(FEEDBACK_SUBMIT_RPC_METHOD)?.({ draftId: draft.draftId, description: "x" })

    expect(first).toEqual({ kind: "refused", reason: "service-unavailable", code: "unknown" })
    expect(second).toEqual({ kind: "sent", reportId: "rpt_retry" })
  })

  test("#given a client that prepares many drafts #when it keeps preparing #then the engine keeps only a bounded number and the oldest stops being submittable", async () => {
    const { api, handlers, component } = host({ withRedactor: true })
    await component.register(api, { logger: console, config: { getFlag: () => undefined } })
    const ids: string[] = []
    for (let index = 0; index < 20; index++)
      ids.push(((await handlers.get(FEEDBACK_PREPARE_RPC_METHOD)?.({})) as { draftId: string }).draftId)

    expect(await handlers.get(FEEDBACK_SUBMIT_RPC_METHOD)?.({ draftId: ids[0], description: "x" })).toEqual({
      kind: "refused",
      reason: "unavailable",
    })
    expect(await handlers.get(FEEDBACK_SUBMIT_RPC_METHOD)?.({ draftId: ids.at(-1), description: "x" })).toEqual({
      kind: "sent",
      reportId: "rpt_9",
    })
  })

  test("#given the TUI #when the user runs /bug and /feedback #then they are sent as a bug and as feedback", async () => {
    const { pi, api, component, sent } = host({ withRedactor: true })
    await component.register(api, { logger: console, config: { getFlag: () => undefined } })
    const ctx = {
      ...sessionCtx,
      ui: { input: async () => undefined, select: async () => "Send report", notify: () => undefined },
    }
    const handlerOf = (name: string) =>
      pi.commands.find((entry) => entry.name === name)?.options.handler as (args: string, ctx: unknown) => Promise<void>

    await handlerOf("bug")("it broke", ctx)
    await handlerOf("feedback")("an idea", ctx)

    expect(sent.map((body) => JSON.parse(body).kind)).toEqual(["bug", "feedback"])
  })

  test("#given the desktop reports from a thread that is not an OmO session #when it asks for no session #then no conversation is attached even though a session is live", async () => {
    const { pi, api, handlers, component } = host({ withRedactor: true })
    await component.register(api, { logger: console, config: { getFlag: () => undefined } })
    await pi.dispatch("session_start", {}, sessionCtx)

    const draft = (await handlers.get(FEEDBACK_PREPARE_RPC_METHOD)?.({ sessionId: null })) as {
      sections: { id: string }[]
    }

    expect(draft.sections.map((section) => section.id)).not.toContain("session")
  })

  test("#given token-shaped values in id and email identity fields #when the report is prepared #then they go through the redactor and are dropped instead of sent", async () => {
    const pi = new FakeExtensionAPI()
    const handlers = new Map<string, Handler>()
    const api = pi as unknown as SenpiExtensionAPI
    const redacted: string[] = []
    Object.assign(api, {
      rpc: { emit: () => undefined, handle: (name: string, handler: Handler) => handlers.set(name, handler) },
      redactForUpload: (text: string) => {
        redacted.push(text)
        let n = 0
        const out = text.replace(/(sk-proj-[A-Za-z0-9]{8,}|ghp_[A-Za-z0-9]{8,})/g, () => {
          n++
          return "<redacted>"
        })
        return { text: out, counts: { credential: n } }
      },
    })
    const stateDir = mkdtempSync(join(tmpdir(), "omo-feedback-idtok-"))
    dirs.push(stateDir)
    const component = createFeedbackComponent({
      env: { OMO_CODING_AGENT_DIR: join(stateDir, "agent"), DO_NOT_TRACK: "1" },
      stateDir,
    })
    await component.register(api, { logger: console, config: { getFlag: () => undefined } })

    const draft = (await handlers.get(FEEDBACK_PREPARE_RPC_METHOD)?.({
      identity: {
        accountId: "sk-proj-abcdefghijkl",
        userId: "ghp_abcdefghijklmnop",
        email: "ghp_abcdefghijklmnop@x.dev",
        deviceId: "dev_1",
        plan: "pro",
      },
    })) as { sections: { id: string; text: string }[] }

    const body = JSON.stringify(draft)
    expect(body).not.toContain("sk-proj-abcdefghijkl")
    expect(body).not.toContain("ghp_abcdefghijklmnop")
    expect(draft.sections.find((section) => section.id === "identity")?.text).toContain("dev_1")
    expect(redacted).toEqual(expect.arrayContaining(["sk-proj-abcdefghijkl", "ghp_abcdefghijklmnop", "dev_1", "pro"]))
  })

  test("#given the latest session shut down while another is still live #when the desktop omits the session #then the other live session is used", async () => {
    const { pi, api, handlers, component } = host({ withRedactor: true })
    await component.register(api, { logger: console, config: { getFlag: () => undefined } })
    const sessionFor = (id: string, text: string) => ({
      sessionManager: {
        getSessionId: () => id,
        getBranch: async () => [
          {
            type: "message",
            timestamp: "2026-10-19T02:00:00.000Z",
            message: { role: "user", content: [{ type: "text", text }] },
          },
        ],
      },
    })
    const a = sessionFor("ses_a", "message from A")
    const b = sessionFor("ses_b", "message from B")
    await pi.dispatch("session_start", {}, a)
    await pi.dispatch("session_start", {}, b)
    await pi.dispatch("session_shutdown", {}, b)

    const draft = (await handlers.get(FEEDBACK_PREPARE_RPC_METHOD)?.({})) as {
      sections: { id: string; text: string }[]
    }

    expect(draft.sections.find((section) => section.id === "session")?.text).toContain("message from A")
  })

  test("#given a live session whose history cannot be read #when the report is prepared #then a draft without the conversation comes back instead of an error", async () => {
    const { pi, api, handlers, component } = host({ withRedactor: true })
    await component.register(api, { logger: console, config: { getFlag: () => undefined } })
    await pi.dispatch(
      "session_start",
      {},
      {
        sessionManager: {
          getSessionId: () => "ses_x",
          getBranch: async () => {
            throw new Error("broken")
          },
        },
      },
    )

    const draft = (await handlers.get(FEEDBACK_PREPARE_RPC_METHOD)?.({})) as {
      draftId?: string
      sections: { id: string }[]
    }

    expect(typeof draft.draftId).toBe("string")
    expect(draft.sections.map((section) => section.id)).not.toContain("session")
  })

  test("#given the desktop retries with the key it kept from an unknown send #when submit runs on a freshly prepared draft #then the kept key is used, and a malformed key is ignored", async () => {
    const { api, handlers, component, requests: sent } = host({ withRedactor: true })
    await component.register(api, { logger: console, config: { getFlag: () => undefined } })

    const first = (await handlers.get(FEEDBACK_PREPARE_RPC_METHOD)?.({})) as { draftId: string }
    await handlers.get(FEEDBACK_SUBMIT_RPC_METHOD)?.({
      draftId: first.draftId,
      description: "x",
      idempotencyKey: "feedback-drf_kept-1",
    })
    const second = (await handlers.get(FEEDBACK_PREPARE_RPC_METHOD)?.({})) as { draftId: string }
    await handlers.get(FEEDBACK_SUBMIT_RPC_METHOD)?.({
      draftId: second.draftId,
      description: "x",
      idempotencyKey: "not a key\nx",
    })

    expect(new Headers(sent[0]?.headers).get("idempotency-key")).toBe("feedback-drf_kept-1")
    expect(new Headers(sent[1]?.headers).get("idempotency-key")).toBe(`feedback-${second.draftId}`)
  })
})

describe("report prompt after OmO stopped unexpectedly", () => {
  const leaveMarker = (stateDir: string, pid: number, startedAt = "2026-10-20T01:00:00.000Z") => {
    mkdirSync(join(stateDir, "feedback", "running"), { recursive: true })
    writeFileSync(join(stateDir, "feedback", "running", `${pid}.json`), JSON.stringify({ pid, startedAt }))
  }
  const markers = (stateDir: string) => {
    try {
      return readdirSync(join(stateDir, "feedback", "running")).sort()
    } catch {
      return []
    }
  }
  const launch = async (options: {
    stateDir?: string
    pid: number
    response?: () => Response
    alive?: (pid: number) => boolean
    choices?: string[]
    hasUI?: boolean
    mode?: string
    extraEnv?: Record<string, string>
  }) => {
    const stops: (() => void)[] = []
    const made = host({
      withRedactor: true,
      ...(options.response ? { response: options.response } : {}),
      ...(options.stateDir === undefined ? {} : { stateDir: options.stateDir }),
      ...(options.extraEnv === undefined ? {} : { extraEnv: options.extraEnv }),
      component: {
        crashMarker: { pid: options.pid, isAlive: options.alive ?? (() => false) },
        watchStopSignals: (stop) => stops.push(stop),
      },
    })
    const deferred: (() => void | Promise<void>)[] = []
    await made.component.register(made.api, {
      logger: console,
      config: { getFlag: () => undefined },
      deferStartupWork: (_label, work) => deferred.push(work),
    })
    const selects: string[][] = []
    const notices: string[] = []
    const choices = [...(options.choices ?? [])]
    const ctx = {
      ...sessionCtx,
      hasUI: options.hasUI ?? true,
      mode: options.mode ?? "tui",
      ui: {
        input: async () => "it stopped while answering",
        select: async (_title: string, offered: string[]) => {
          selects.push(offered)
          return choices.shift()
        },
        notify: (message: string) => notices.push(message),
      },
    }
    await made.pi.dispatch("session_start", {}, ctx)
    return { ...made, ctx, deferred, selects, notices, stops }
  }
  const bugCommand = (launched: Awaited<ReturnType<typeof launch>>) =>
    launched.pi.commands.find((entry) => entry.name === "bug")?.options.handler as (
      args: string,
      ctx: unknown,
    ) => Promise<void>

  // oh-my-openagent#17092: a terminal started by an orchestrator gets its task typed in right after start; a dialog
  // opened at first paint took that input, so the agent began with no task.
  test("#given disabled intake #when retrying a crash #then opt-out blocks replay and retry preserves the original crash", async () => {
    const { stateDir } = await launch({ pid: 1100 })
    leaveMarker(stateDir, 4242, "2026-10-20T01:00:00.000Z")
    const failed = await launch({
      stateDir,
      pid: 1101,
      choices: ["Send report"],
      response: () => Response.json({ error: { code: "reports_disabled" } }, { status: 503 }),
    })
    await failed.deferred[0]?.()
    await bugCommand(failed)("", failed.ctx)
    expect(failed.sent[0]).toContain("2026-10-20T01:00:00.000Z")
    const args = `retry ${new Headers(failed.requests[0]?.headers).get("idempotency-key")}`
    const off = await launch({ stateDir, pid: 1102, choices: ["Send report"], extraEnv: { OMO_DISABLE_FEEDBACK: "1" } })
    await bugCommand(off)(args, off.ctx)
    expect(off.sent).toHaveLength(0)
    const next = await launch({ stateDir, pid: 1103, choices: ["Send report"] })
    await bugCommand(next)(args, next.ctx)
    expect(next.sent).toEqual(failed.sent)
  })

  test("#given an earlier OmO process left its marker #when the next interactive session starts #then the report offer is a notice and no dialog claims the first input", async () => {
    const seeded = await launch({ pid: 1500 })
    leaveMarker(seeded.stateDir, 4141)
    const next = await launch({ stateDir: seeded.stateDir, pid: 1501, alive: (pid) => pid === 1500 })

    expect(next.deferred).toHaveLength(1)
    await next.deferred[0]?.()

    expect(next.selects).toEqual([])
    expect(next.notices).toHaveLength(1)
    expect(next.sent).toHaveLength(0)
  })

  test("#given the crash notice was shown and the report already sent once #when /bug runs again #then the later report has no crash section", async () => {
    const seeded = await launch({ pid: 1600 })
    leaveMarker(seeded.stateDir, 4646)
    const next = await launch({
      stateDir: seeded.stateDir,
      pid: 1601,
      alive: (pid) => pid === 1600,
      choices: ["Send report", "Send report"],
    })
    await next.deferred[0]?.()
    await bugCommand(next)("", next.ctx)
    await bugCommand(next)("again", next.ctx)

    const crashSections = next.sent.map(
      (body) => JSON.parse(body).sections.filter((section: { id: string }) => section.id === "crash").length,
    )
    expect(crashSections).toEqual([1, 0])
  })

  test("#given an earlier OmO process left its marker #when the next interactive session starts and the user runs /bug #then the report carries the crash section and goes through the usual preview", async () => {
    const first = await launch({ pid: 1000, choices: [] })
    leaveMarker(first.stateDir, 4242, "2026-10-20T01:00:00.000Z")
    const next = await launch({
      stateDir: first.stateDir,
      pid: 1001,
      alive: (pid) => pid === 1000,
      choices: ["Send report"],
    })

    expect(next.deferred).toHaveLength(1)
    await next.deferred[0]?.()
    expect(next.notices).toEqual([expect.stringContaining("/bug")])
    await bugCommand(next)("", next.ctx)

    expect(next.selects[0]).toEqual(["Send report", "See exactly what is sent", "Cancel"])
    expect(next.sent).toHaveLength(1)
    const crash = JSON.parse(next.sent[0] ?? "{}").sections.find((section: { id: string }) => section.id === "crash")
    expect(crash.text).toContain("2026-10-20T01:00:00.000Z")
    expect(markers(next.stateDir)).toEqual(["1000.json", "1001.json"])
  })

  test("#given the notice was shown once #when OmO launches again #then the same stopped run is never offered twice", async () => {
    const seeded = await launch({ pid: 2000 })
    leaveMarker(seeded.stateDir, 4343)
    const asked = await launch({
      stateDir: seeded.stateDir,
      pid: 2001,
      alive: (pid) => pid === 2000,
    })
    expect(asked.deferred).toHaveLength(1)
    await asked.deferred[0]?.()
    expect(asked.notices).toHaveLength(1)
    expect(asked.sent).toHaveLength(0)

    const again = await launch({ stateDir: seeded.stateDir, pid: 2002, alive: (pid) => pid === 2000 || pid === 2001 })
    expect(again.deferred).toHaveLength(0)
  })

  test("#given the user chose Don't ask again under the earlier prompt #when a later run also stops unexpectedly #then OmO does not offer", async () => {
    const seeded = await launch({ pid: 3000 })
    mkdirSync(join(seeded.stateDir, "feedback"), { recursive: true })
    writeFileSync(join(seeded.stateDir, "feedback", "crash-prompt.json"), JSON.stringify({ dontAsk: true }))

    leaveMarker(seeded.stateDir, 4545)
    const later = await launch({ stateDir: seeded.stateDir, pid: 3002, alive: (pid) => pid === 3000 || pid === 3001 })
    expect(later.deferred).toHaveLength(0)
  })

  test("#given a session that quits cleanly or is stopped by a signal #when it ends #then it leaves no marker, while a reload keeps it", async () => {
    const quitting = await launch({ pid: 5000 })
    expect(markers(quitting.stateDir)).toEqual(["5000.json"])
    await quitting.pi.dispatch("session_shutdown", { type: "session_shutdown", reason: "reload" }, quitting.ctx)
    expect(markers(quitting.stateDir)).toEqual(["5000.json"])
    await quitting.pi.dispatch("session_shutdown", { type: "session_shutdown", reason: "quit" }, quitting.ctx)
    expect(markers(quitting.stateDir)).toEqual([])

    const signalled = await launch({ pid: 6000 })
    expect(signalled.stops).toHaveLength(1)
    signalled.stops[0]?.()
    expect(markers(signalled.stateDir)).toEqual([])
  })

  test("#given another OmO is still running #when a session starts #then its marker is neither reported nor removed", async () => {
    const seeded = await launch({ pid: 7000 })
    leaveMarker(seeded.stateDir, 7777)
    const next = await launch({ stateDir: seeded.stateDir, pid: 7001, alive: (pid) => pid === 7000 || pid === 7777 })
    expect(next.deferred).toHaveLength(0)
    expect(markers(seeded.stateDir)).toEqual(["7000.json", "7001.json", "7777.json"])
  })

  test("#given a session without an interactive UI or inside the desktop app #when it starts #then it neither records a marker nor asks", async () => {
    const seeded = await launch({ pid: 8000, hasUI: false })
    expect(markers(seeded.stateDir)).toEqual([])
    leaveMarker(seeded.stateDir, 8888)

    const headless = await launch({ stateDir: seeded.stateDir, pid: 8001, hasUI: false })
    const desktop = await launch({ stateDir: seeded.stateDir, pid: 8002, extraEnv: { OMO_NATIVE_SURFACE: "desktop" } })
    expect(headless.deferred).toHaveLength(0)
    expect(desktop.deferred).toHaveLength(0)
    expect(markers(seeded.stateDir)).toEqual(["8888.json"])

    const interactive = await launch({ stateDir: seeded.stateDir, pid: 8003 })
    expect(interactive.deferred).toHaveLength(1)
    expect(markers(seeded.stateDir)).toEqual(["8003.json"])
  })

  test("#given three interactive extension generations in one process #when each starts a session #then one SIGTERM listener stays installed and it stops the latest marker", async () => {
    const before = new Set(process.listeners("SIGTERM"))
    const added = () => process.listeners("SIGTERM").filter((listener) => !before.has(listener))
    const generations: ReturnType<typeof host>[] = []
    try {
      for (let generation = 0; generation < 3; generation++) {
        const made = host({
          withRedactor: true,
          ...(generations[0] === undefined ? {} : { stateDir: generations[0].stateDir }),
          component: { crashMarker: { pid: 9500, isAlive: () => false } },
        })
        await made.component.register(made.api, { logger: console, config: { getFlag: () => undefined } })
        await made.pi.dispatch("session_start", {}, { ...sessionCtx, hasUI: true, mode: "tui" })
        generations.push(made)
      }
      expect(added()).toHaveLength(1)
      expect(markers(generations[0]?.stateDir ?? "")).toEqual(["9500.json"])
      added()[0]?.("SIGTERM")
      expect(markers(generations[0]?.stateDir ?? "")).toEqual([])
    } finally {
      for (const signal of ["SIGHUP", "SIGTERM"] as const)
        for (const listener of process.listeners(signal)) if (!before.has(listener)) process.off(signal, listener)
    }
  })

  test("#given an interactive generation that tracked this process #when its session ends with nothing else holding it #then the process stop listener keeps none of it and still removes its marker", async () => {
    const before = new Set(process.listeners("SIGTERM"))
    const added = () => process.listeners("SIGTERM").filter((listener) => !before.has(listener))
    const stateDir = mkdtempSync(join(tmpdir(), "omo-feedback-retired-"))
    dirs.push(stateDir)
    try {
      const retired = await (async () => {
        const made = host({
          withRedactor: true,
          stateDir,
          component: { crashMarker: { pid: 9600, isAlive: () => false } },
        })
        const componentCtx = { logger: console, config: { getFlag: () => undefined } }
        const ctx = { ...sessionCtx, hasUI: true, mode: "tui" }
        await made.component.register(made.api, componentCtx)
        await made.pi.dispatch("session_start", {}, ctx)
        await made.pi.dispatch("session_shutdown", { reason: "new" }, ctx)
        return [new WeakRef(made.pi), new WeakRef(componentCtx), new WeakRef(ctx)]
      })()

      expect(await reachableAfterCollection(retired)).toBe(0)
      expect(added()).toHaveLength(1)
      expect(markers(stateDir)).toEqual(["9600.json"])
      added()[0]?.("SIGTERM")
      expect(markers(stateDir)).toEqual([])
    } finally {
      for (const signal of ["SIGHUP", "SIGTERM"] as const)
        for (const listener of process.listeners(signal)) if (!before.has(listener)) process.off(signal, listener)
    }
  })

  // Review 4874601407: senpi's RPC mode binds a real UI context (hasUI: true) with no person to answer it.
  test("#given an RPC engine starts after a crash and before the next TUI #when both start #then only the TUI is offered the report and the RPC engine leaves the marker alone", async () => {
    const seeded = await launch({ pid: 9000 })
    leaveMarker(seeded.stateDir, 9999)

    const rpc = await launch({ stateDir: seeded.stateDir, pid: 9001, mode: "rpc", alive: (pid) => pid === 9000 })
    expect(rpc.deferred).toHaveLength(0)
    expect(markers(seeded.stateDir)).toEqual(["9000.json", "9999.json"])

    const tui = await launch({
      stateDir: seeded.stateDir,
      pid: 9002,
      alive: (pid) => pid === 9000 || pid === 9001,
    })
    expect(tui.deferred).toHaveLength(1)
    await tui.deferred[0]?.()
    expect(tui.notices).toHaveLength(1)
    expect(markers(seeded.stateDir)).toEqual(["9000.json", "9002.json"])
  })
})
