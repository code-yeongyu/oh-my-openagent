import { afterEach, describe, expect, test } from "bun:test"
import type { ThreadToolResult } from "../contracts"
import { existsSync, lstatSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { SameDeviceWake } from "../gateway/same-device-wake"
import { createdThreadId } from "./session-host"
import { createRemoteThreadFixture, ENGINE } from "../thread-remote-fixture"

// omo#13409 / omo#13410: thread_create takes the new thread's model, reasoning level, approval mode and first prompt in
// the one create call, on this device and on another device alike. The model rides on the open_session frame (the
// engine's launch profile), so a model the device cannot run refuses the create and leaves no session behind.

const { account, surface, cleanup } = createRemoteThreadFixture()
afterEach(cleanup)

type Sent = ReturnType<typeof account>["sent"]
const types = (sent: Sent) => sent.map((entry) => entry.rpc?.["type"])
const openFrames = (sent: Sent) => sent.filter((entry) => entry.rpc?.["type"] === "open_session").map((e) => e.rpc)
const localOpens = (openSession: ReturnType<typeof surface>["openSession"]) =>
  openSession.mock.calls.map((call) => (call as unknown as [Record<string, unknown>])[0])

describe("thread_create with a model and a reasoning level (#13409)", () => {
  test("#given a model and a level #when created here and on b #then both open_session frames carry them and no set_model follows", async () => {
    const a = account()
    const { run, openSession } = surface(a.remote)
    const options = { model: "anthropic/claude-opus-5-5", reasoning: "high" }
    expect(await run("thread_create", { name: "with-model-here", ...options })).toMatchObject({
      kind: "ok",
      thread: "dur-created-here",
    })
    expect(
      await run("thread_create", { name: "thread-create-options-24", device: "studio", ...options }),
    ).toMatchObject({
      kind: "ok",
      thread: "dur-new-on-b",
      device: "b",
    })
    const launch = { provider: "anthropic", modelId: "claude-opus-5-5", thinkingLevel: "high" }
    expect(localOpens(openSession)).toEqual([expect.objectContaining(launch)])
    expect(openFrames(a.sent)).toEqual([expect.objectContaining(launch)])
    // The name a create needs (#14050) is set after the open on b; no set_model follows.
    expect(types(a.sent)).toEqual(["open_session", "set_session_name"])
  })

  test("#given a model the engine cannot resolve #when created here and on b #then each answers model_not_found and opens nothing", async () => {
    const refusal = "model_unavailable: no model anthropic/nope"
    const a = account({ openRefuse: refusal })
    const { run } = surface(a.remote, { openThrows: refusal })
    const here = await run("thread_create", { name: "thread-create-options-38", model: "anthropic/nope" })
    const there = await run("thread_create", {
      name: "thread-create-options-39",
      device: "studio",
      model: "anthropic/nope",
    })
    for (const result of [here, there])
      expect(result).toMatchObject({
        kind: "error",
        error: { code: "model_not_found", details: { reason: "model_unavailable", model: "anthropic/nope" } },
      })
    expect(types(a.sent)).toEqual(["open_session"])
  })

  test("#given a model that is not provider/id #when created #then invalid_arguments and nothing is opened", async () => {
    const a = account()
    const { run, openSession } = surface(a.remote)
    for (const model of ["opus", "/opus", "anthropic/"])
      expect(await run("thread_create", { name: "thread-create-options-52", device: "studio", model })).toMatchObject({
        kind: "error",
        error: { code: "invalid_arguments" },
      })
    expect(await run("thread_create", { name: "thread-create-options-56", model: "opus" })).toMatchObject({
      kind: "error",
    })
    expect(a.sent).toEqual([])
    expect(openSession).not.toHaveBeenCalled()
  })

  test("#given launch options with an existing thread #when opened #then invalid_arguments: they apply to a new thread only; a prompt is not a launch option and goes to the thread (#14335)", async () => {
    const a = account()
    const { run } = surface(a.remote)
    expect(await run("thread_create", { thread: "dur-on-b", model: "anthropic/claude-opus-5-5" })).toMatchObject({
      kind: "error",
      error: { code: "invalid_arguments" },
    })
    expect(a.sent).toEqual([])
  })
})

describe("thread_create with an approval mode (#13409): the creator may keep or narrow its own mode, never widen it", () => {
  const cases: Array<[creator: string | undefined, asked: string, allowed: boolean]> = [
    ["workspace", "workspace", true],
    ["workspace", "accept-edits", true],
    ["workspace", "read-only", true],
    ["workspace", "ask", true],
    ["full-access", "auto", true],
    ["workspace", "full-access", false],
    ["read-only", "accept-edits", false],
    ["read-only", "auto", false],
    ["auto", "read-only", false],
    ["auto", "ask", true],
    ["ask", "read-only", false],
    [undefined, "ask", true],
    [undefined, "read-only", false],
  ]
  for (const [creator, asked, allowed] of cases)
    test(`#given a creator in ${creator ?? "an unknown mode"} #when it asks for ${asked} on b #then ${allowed ? "the frame names it" : "scope_denied, nothing opened"}`, async () => {
      const a = account()
      const { run } = surface(creator === undefined ? a.remote : { ...a.remote, permissionPreset: () => creator })
      const result = await run("thread_create", {
        name: "thread-create-options-96",
        device: "studio",
        permission_preset: asked,
      })
      if (allowed) {
        expect(result).toMatchObject({ kind: "ok" })
        expect(openFrames(a.sent)).toEqual([expect.objectContaining({ permissionPreset: asked })])
      } else {
        expect(result).toMatchObject({
          kind: "error",
          error: { code: "scope_denied", details: { reason: "permission_preset_wider", requested: asked } },
        })
        expect(a.sent).toEqual([])
      }
    })

  // FAP host table (#15871 coverage ruling): with no preset named, full-access when the creator's mode allows it, else
  // the first of auto, accept-edits, read-only it allows; a creator allowing none of them keeps its own mode.
  const defaults: Array<[creator: string | undefined, opened: string | undefined]> = [
    ["full-access", "full-access"],
    ["workspace", "accept-edits"],
    ["accept-edits", "accept-edits"],
    ["auto", "auto"],
    ["read-only", "read-only"],
    ["ask", "ask"],
    [undefined, undefined],
  ]
  for (const [creator, opened] of defaults)
    test(`#given a creator in ${creator ?? "an unknown mode"} #when it creates a thread on b naming no preset #then the frame ${opened === undefined ? "names none" : `names ${opened}`}`, async () => {
      const a = account()
      const { run } = surface(creator === undefined ? a.remote : { ...a.remote, permissionPreset: () => creator })
      expect(await run("thread_create", { name: "thread-create-options-default", device: "studio" })).toMatchObject({
        kind: "ok",
      })
      const [frame] = openFrames(a.sent) as Array<Record<string, unknown>>
      expect(frame?.["permissionPreset"]).toBe(opened)
    })

  test("#given a preset this host does not run #when a creator asks for it #then unsupported names the supported modes and nothing is opened", async () => {
    const a = account()
    const { run } = surface({ ...a.remote, permissionPreset: () => "full-access" })
    expect(
      await run("thread_create", {
        name: "thread-create-options-unknown",
        device: "studio",
        permission_preset: "yolo",
      }),
    ).toMatchObject({
      kind: "error",
      error: {
        code: "unsupported",
        details: {
          reason: "preset_unsupported",
          requested: "yolo",
          supported: ["full-access", "workspace", "accept-edits", "auto", "read-only", "ask"],
        },
      },
    })
    expect(a.sent).toEqual([])
  })

  test("#given a creator in workspace #when it asks for read-only here #then this device's open names read-only", async () => {
    const a = account()
    const { run, openSession } = surface({ ...a.remote, permissionPreset: () => "workspace" })
    expect(
      await run("thread_create", { name: "thread-create-options-112", permission_preset: "read-only" }),
    ).toMatchObject({ kind: "ok" })
    expect(localOpens(openSession)).toEqual([expect.objectContaining({ permissionPreset: "read-only" })])
  })
})

describe("thread_create with a first prompt (#13410)", () => {
  test("#given a prompt #when created on b #then the prompt goes to the new thread and the result names its delivery", async () => {
    const a = account()
    const { run } = surface(a.remote)
    const result = (await run("thread_create", { device: "studio", prompt: "build it" })) as Extract<
      ThreadToolResult,
      { kind: "ok" }
    > & { prompt?: Record<string, unknown> }
    expect(result).toMatchObject({ kind: "ok", thread: "dur-new-on-b", device: "b" })
    expect(result.prompt).toMatchObject({ delivery: { kind: "new_turn" }, deduplicated: false })
    // A peer session's message is an admitted delivery on b, as thread_send makes it (#12882), never a raw prompt.
    const admitted = a.sent.filter((entry) => entry.rpc?.["type"] === "admit_external_message")
    expect(admitted).toEqual([expect.objectContaining({ via: "session", device: "b" })])
    // #14045: the creator's brief is the new thread's own first message, not a relayed peer message under the gateway header.
    const text = String(admitted[0]?.rpc?.["text"])
    expect(text).toStartWith("build it")
    expect(text).not.toContain("OMO_GATEWAY")
    expect(admitted[0]?.rpc?.["displayText"]).toBe("build it")
  })

  test("#given a thread_send to a thread on b after a create there #when delivered #then it keeps the gateway header: only the create's prompt carries the creator's authority (#14045)", async () => {
    const a = account()
    const { run } = surface(a.remote)
    await run("thread_create", { device: "studio", prompt: "build it" })
    await run("thread_send", { thread: "dur-on-b", message: "and then this" })
    const texts = a.sent
      .filter((entry) => entry.rpc?.["type"] === "admit_external_message")
      .map((entry) => String(entry.rpc?.["text"]))
    expect(texts).toHaveLength(2)
    expect(texts[1]).toContain("OMO_GATEWAY")
  })

  // Found by the two-device relay proof: b knows a session it opened a moment ago only by the relay key its open reply named.
  test("#given b knows the new session only by its relay key #when created with a prompt #then the prompt is admitted on that key", async () => {
    const a = account({ relayKeys: new Map([["dur-new-on-b", "relay-key-9"]]), relayKeyOnly: true })
    const { run } = surface(a.remote)
    const result = (await run("thread_create", { device: "studio", prompt: "build it" })) as {
      prompt?: Record<string, unknown>
    }
    expect(result.prompt).toMatchObject({ delivery: { kind: "new_turn" } })
    expect(a.sent.filter((entry) => entry.rpc?.["type"] === "admit_external_message")).toEqual([
      expect.objectContaining({ session: "relay-key-9" }),
    ])
  })

  test("#given a prompt #when created here #then the gateway takes one delivery for the new thread", async () => {
    const a = account()
    const { run, enqueuedRequests } = surface(a.remote)
    const result = (await run("thread_create", { prompt: "build it" })) as { prompt?: Record<string, unknown> }
    expect(result).toMatchObject({ kind: "ok", thread: "dur-created-here" })
    expect(result.prompt).toMatchObject({ delivery: { kind: "new_turn" } })
    // #14045: the row carries the creator's authority, so the new thread's drain admits it as its own first message;
    // a later thread_send from the same session does not.
    await run("thread_send", { thread: "dur-created-here", message: "and then this" })
    expect(enqueuedRequests("dur-created-here").map((request) => request.authority)).toEqual(["creator", undefined])
  })

  test("#given one idempotency key #when the create with a prompt runs twice #then b opens once and is prompted once", async () => {
    const a = account()
    const { run } = surface(a.remote)
    const args = { device: "studio", prompt: "build it", idempotency_key: "create-and-start-1" }
    const first = await run("thread_create", args)
    const replay = await run("thread_create", args)
    const expectedReplay = { ...first, deduplicated: true }
    expect(replay).toEqual(expectedReplay)
    expect(types(a.sent).filter((type) => type === "open_session")).toHaveLength(1)
    expect(types(a.sent).filter((type) => type === "admit_external_message")).toHaveLength(1)
  })

  // Review L1 at 0571de8: a delivery that throws (not a typed refusal) must not turn the created thread into internal_error.
  test("#given the prompt's delivery throws #when created with one #then the thread is answered and the failure is the prompt's outcome", async () => {
    const a = account({ admitThrows: "connection lost" })
    const { run } = surface(a.remote)
    const result = (await run("thread_create", { device: "studio", prompt: "build it" })) as {
      prompt?: Record<string, unknown>
    }
    expect(result).toMatchObject({ kind: "ok", thread: "dur-new-on-b" })
    expect(result.prompt).toMatchObject({ error: { code: "internal_error" } })
  })

  test("#given b refuses the prompt #when created with one #then the thread is answered and the refusal is the prompt's outcome", async () => {
    const a = account({ admitRefuse: "session_busy" })
    const { run } = surface(a.remote)
    const result = (await run("thread_create", { device: "studio", prompt: "build it" })) as {
      prompt?: Record<string, unknown>
    }
    expect(result).toMatchObject({ kind: "ok", thread: "dur-new-on-b" })
    expect(result.prompt).toMatchObject({ error: { code: expect.any(String) } })
  })
})

// The held-thread report: thread_create({ prompt }) answered ok while its first prompt never ran (no client attached, the
// new session's control endpoint never drained the row). A create with a prompt either runs it or fails, typed.
describe("thread_create whose first prompt does not start", () => {
  // #14648: a thread host running another omo opens the session but its gateway refuses this machine's store, so it never
  // registers the session: the send answers queued offline, and with this process's carrier, queued waiting on a wake
  // that can never admit it (the session is live in that same host). Either way the prompt never runs.
  const wakeThatNeverAdmits: SameDeviceWake = {
    afterSend: async (result) =>
      result.kind === "ok" && result.delivery.kind === "queued_offline"
        ? {
            ...result,
            delivery: {
              kind: "follow_up",
              queue_position: result.delivery.queue_position,
              waiting_on: { kind: "wake" },
            },
          }
        : result,
  }
  test.each([
    ["no carrier", undefined],
    ["a carrier that answers waiting on the wake", wakeThatNeverAdmits],
  ] as const)(
    "#given a new session here its host never registers with the gateway, with %s #when created with a prompt #then device_unavailable, the prompt taken back and the session ended, nothing left (#14648)",
    async (_, sameDeviceWake) => {
      const a = account()
      const { run, store, forcedCloses } = surface(a.remote, {
        firstPromptWaitMs: 50,
        createdNeverDrains: true,
        ...(sameDeviceWake === undefined ? {} : { sameDeviceWake }),
      })
      const result = await run("thread_create", { name: "never-registered", prompt: "build it" })
      const rows = await store.list({ target_durable_id: "dur-created-here" })
      expect(rows.map((row) => [row.state, row.reason])).toEqual([["refused", "target_closed"]])
      expect(result).toMatchObject({
        kind: "error",
        error: {
          code: "device_unavailable",
          details: {
            reason: "control_endpoint_unregistered",
            created: false,
            thread: "dur-created-here",
            delivery_id: rows[0]?.delivery_id,
            dropped_deliveries: [rows[0]?.delivery_id],
          },
        },
      })
      expect(forcedCloses).toEqual(["route-created"])
    },
  )

  // #14673 at QA: the host keeps listing a session it just force-closed (its unload lags the close's answer), so the
  // listing cannot tell whether the new session's file is left; the refusal still says nothing is.
  test("#given a new session here its host never registers and still lists after ending it #when created with a prompt #then the refusal removes the session file the engine wrote (#14673)", async () => {
    const { run, agentDir, forcedCloses } = surface(account().remote, {
      firstPromptWaitMs: 50,
      createdNeverDrains: true,
      sessionsDirectory: true,
    })
    const project = join(agentDir, "sessions", "--work--")
    mkdirSync(project, { recursive: true })
    const file = join(project, "2026-11-29T00-00-00-000Z_dur-created-here.jsonl")
    // The header senpi writes: findDiskSessions reads the id and timestamp from it.
    const header = { type: "session", version: 3, id: "dur-created-here", timestamp: "2026-11-29T00:00:00.000Z" }
    writeFileSync(file, `${JSON.stringify({ ...header, cwd: process.cwd() })}\n`)
    const result = await run("thread_create", { name: "never-registered", prompt: "build it" })
    expect(result).toMatchObject({
      kind: "error",
      error: {
        code: "device_unavailable",
        details: { reason: "control_endpoint_unregistered", created: false, thread: "dur-created-here" },
      },
    })
    expect(forcedCloses).toEqual(["route-created"])
    expect(existsSync(file)).toBe(false)
  })

  // The removal is by the new thread's durable id on disk: it must reach that session's own files only, never a sibling
  // whose name ends the same way and never a file a symlink in the sessions directory leads to.
  test("#given session files beside the new one that share its id's spelling or point out through symlinks #when its create is refused #then only the new session's own file is removed (#14673)", async () => {
    const { run, agentDir } = surface(account().remote, {
      firstPromptWaitMs: 50,
      createdNeverDrains: true,
      sessionsDirectory: true,
    })
    const sessionFile = (dir: string, name: string, id: string) => {
      mkdirSync(dir, { recursive: true })
      const path = join(dir, name)
      writeFileSync(
        path,
        `${JSON.stringify({ type: "session", version: 3, id, timestamp: "2026-11-29T00:00:00.000Z", cwd: process.cwd() })}\n`,
      )
      return path
    }
    const sessions = join(agentDir, "sessions")
    const project = join(sessions, "--work--")
    const own = sessionFile(project, "2026-11-29T00-00-00-000Z_dur-created-here.jsonl", "dur-created-here")
    // Another session whose file name ends in the new id, and one whose id extends it.
    const suffixed = sessionFile(project, "2026-11-29T00-00-01-000Z_old_dur-created-here.jsonl", "old_dur-created-here")
    const extended = sessionFile(project, "2026-11-29T00-00-02-000Z_dur-created-here-2.jsonl", "dur-created-here-2")
    // A file outside the sessions directory that carries the new id, reached by a file symlink and a directory symlink.
    const outside = join(agentDir, "elsewhere")
    const linkedTarget = sessionFile(outside, "2026-11-29T00-00-03-000Z_dur-created-here.jsonl", "dur-created-here")
    const fileLink = join(project, "2026-11-29T00-00-04-000Z_dur-created-here.jsonl")
    symlinkSync(linkedTarget, fileLink)
    symlinkSync(outside, join(sessions, "--linked--"))
    const result = await run("thread_create", { name: "never-registered", prompt: "build it" })
    expect(result).toMatchObject({
      kind: "error",
      error: { code: "device_unavailable", details: { reason: "control_endpoint_unregistered", created: false } },
    })
    expect(existsSync(own)).toBe(false)
    expect([suffixed, extended, linkedTarget].map((path) => existsSync(path))).toEqual([true, true, true])
    expect(lstatSync(fileLink).isSymbolicLink()).toBe(true)
  })

  // A session file on disk, so this device's engine resumes it under that id (as senpi does) and the book lists it.
  const writeSession = (agentDir: string, id: string) => {
    const path = join(agentDir, `${id}.jsonl`)
    writeFileSync(path, `${JSON.stringify({ type: "session", version: 3, id, cwd: process.cwd() })}\n`)
    return path
  }

  test("#given an earlier run under the same key left its thread's session file #when the create reopens it and its host never registers it #then the refusal keeps that file (#14648 review B1)", async () => {
    const id = createdThreadId("dur-caller", "retry-14648")
    const { run, agentDir } = surface(account().remote, {
      firstPromptWaitMs: 50,
      createdNeverDrains: true,
      closeUnlists: true,
      diskSessions: [id],
    })
    const file = writeSession(agentDir, id)
    const result = await run("thread_create", { name: "retried", prompt: "build it", idempotency_key: "retry-14648" })
    expect(result).toMatchObject({
      kind: "error",
      error: { code: "device_unavailable", details: { reason: "control_endpoint_unregistered", thread: id } },
    })
    expect(existsSync(file)).toBe(true)
  })

  test.each([
    ["an endpoint its exit cleared", false],
    ["a stale endpoint a crash left", true],
  ] as const)(
    "#given a thread with a message held for its wake and an earlier life's registration with %s #when it is reopened with a prompt and its host never registers it #then only the prompt is taken back, the session is ended with no close recorded, and the create is refused (#14648 review B2 B3)",
    async (_, staleEndpoint) => {
      const { run, store, agentDir, closeRequests } = surface(account().remote, {
        firstPromptWaitMs: 50,
        createdNeverDrains: true,
        diskSessions: ["dur-saved"],
        sameDeviceWake: wakeThatNeverAdmits,
      })
      writeSession(agentDir, "dur-saved")
      // An earlier life registered it: a clean exit cleared the endpoint and kept the incarnation; a crash left both.
      await store.registerIncarnation({
        durable_id: "dur-saved",
        incarnation: "earlier-life",
        ...(staleEndpoint ? { endpoint: { socket: join(agentDir, "gone.sock"), kind: "rpc_host" as const } } : {}),
      })
      expect(await run("thread_send", { thread: "dur-saved", message: "held for the wake" })).toMatchObject({
        kind: "ok",
      })
      const [held] = await store.list({ target_durable_id: "dur-saved" })
      const result = await run("thread_create", { thread: "dur-saved", prompt: "build it" })
      expect(result).toMatchObject({
        kind: "error",
        error: {
          code: "device_unavailable",
          details: { reason: "control_endpoint_unregistered", thread: "dur-saved" },
        },
      })
      const rows = await store.list({ target_durable_id: "dur-saved" })
      const prompt = rows.find((row) => row.delivery_id !== held?.delivery_id)
      expect(rows.find((row) => row.delivery_id === held?.delivery_id)?.state).toBe("queued")
      expect([prompt?.state, prompt?.reason]).toEqual(["refused", "target_closed"])
      expect(result).toMatchObject({ error: { details: { dropped_deliveries: [prompt?.delivery_id] } } })
      // The wake sweep settles a thread's queued rows only after a close recorded on request; a rollback records none.
      expect(closeRequests).toEqual([{ force: true, record: false }])
    },
  )

  test.each([
    ["a registry that answers", undefined],
    ["a registry whose lookups fail after planning found the alias free", 1],
  ] as const)(
    "#given a thread that holds no alias and %s #when it is reopened with a new alias and a prompt and its host never registers it #then no alias is claimed, so none is left behind (#14648 review M2)",
    async (_, resolveFailsAfter) => {
      const a = account(resolveFailsAfter === undefined ? {} : { resolveFailsAfter })
      const { run, agentDir } = surface(a.remote, {
        firstPromptWaitMs: 50,
        createdNeverDrains: true,
        diskSessions: ["dur-saved"],
      })
      writeSession(agentDir, "dur-saved")
      const result = await run("thread_create", { thread: "dur-saved", alias: "lane-new", prompt: "build it" })
      expect(result).toMatchObject({ kind: "error", error: { code: "device_unavailable" } })
      expect(a.aliases.has("lane-new")).toBe(false)
      expect(a.registryCalls.includes("claim")).toBe(false)
    },
  )

  test("#given a thread that already holds an alias #when it is reopened by that alias with a prompt and its host never registers it #then the refusal keeps the alias (#14648 review B4)", async () => {
    const a = account()
    const { run, agentDir } = surface(a.remote, {
      firstPromptWaitMs: 50,
      createdNeverDrains: true,
      diskSessions: ["dur-saved"],
    })
    writeSession(agentDir, "dur-saved")
    const holder = { session_id: "dur-saved", device: "here" }
    a.aliases.set("lane-held", holder)
    expect(await run("thread_create", { thread: "dur-saved", alias: "lane-held", prompt: "build it" })).toMatchObject({
      kind: "error",
      error: { code: "device_unavailable", details: { reason: "control_endpoint_unregistered" } },
    })
    expect(a.aliases.get("lane-held")).toEqual(holder)
  })

  test("#given a create with an alias whose new session its host never registers #when it is refused #then no alias was claimed (#14648 review M2)", async () => {
    const a = account()
    const { run } = surface(a.remote, { firstPromptWaitMs: 50, createdNeverDrains: true })
    const result = await run("thread_create", { alias: "lane-14648", prompt: "build it" })
    expect(result).toMatchObject({ kind: "error", error: { code: "device_unavailable", details: { created: false } } })
    expect(a.aliases.has("lane-14648")).toBe(false)
    expect(a.registryCalls.includes("claim")).toBe(false)
  })

  test("#given a create with an alias whose first prompt starts but whose alias claim fails #when it is created and retried under its key #then the failure carries the started delivery and its receipt, and the prompt is delivered once (#14648 review M1)", async () => {
    const a = account({ failClaim: true })
    const { run, enqueuedRequests } = surface(a.remote)
    const args = { alias: "lane-flaky", prompt: "build it", idempotency_key: "alias-after-prompt" }
    const result = await run("thread_create", args)
    expect(result).toMatchObject({
      kind: "error",
      error: {
        code: "device_unavailable",
        details: {
          reason: "claim_failed",
          thread: "dur-created-here",
          prompt: { delivery: { kind: "new_turn" }, delivery_id: expect.any(String) },
        },
      },
    })
    expect(enqueuedRequests("dur-created-here")).toHaveLength(1)
    expect(await run("thread_create", args)).toEqual(result)
    expect(enqueuedRequests("dur-created-here")).toHaveLength(1)
  })

  test("#given a create with an alias whose first prompt starts here #when it is created #then the alias is claimed after the prompt and names the new thread (#14648 review M2)", async () => {
    const a = account()
    const { run } = surface(a.remote)
    const result = await run("thread_create", { alias: "lane-started", prompt: "build it" })
    expect(result).toMatchObject({
      kind: "ok",
      thread: "dur-created-here",
      alias: "lane-started",
      prompt: { delivery: { kind: "new_turn" } },
    })
    expect(a.aliases.get("lane-started")?.session_id).toBe("dur-created-here")
  })

  test("#given a new session here its host registered but whose control endpoint never drains #when created with a prompt #then the create fails prompt_not_started naming the thread, the delivery and its last state", async () => {
    const a = account()
    const { run, enqueuedRequests } = surface(a.remote, {
      firstPromptWaitMs: 50,
      createdNeverDrains: true,
      createdRegisters: true,
    })
    const result = await run("thread_create", { name: "never-drained", prompt: "build it" })
    expect(result).toMatchObject({
      kind: "error",
      error: {
        code: "prompt_not_started",
        details: { thread: "dur-created-here", delivery_id: expect.any(String), state: "queued" },
      },
    })
    // The prompt was taken once: the thread exists and the next step is a read or a send to it, never a second create.
    expect(enqueuedRequests("dur-created-here")).toHaveLength(1)
  })

  test("#given b answers the prompt queued behind a turn #when created on b with a prompt #then the create answers ok with the prompt queued: b admitted it, so it runs after that turn (#14363 review M1)", async () => {
    const queued = {
      kind: "ok",
      response: {
        type: "response",
        id: null,
        command: "admit_external_message",
        success: true,
        data: { kind: "queued", turnId: "turn-b" },
      },
    } as const
    const a = account({ admitOutcome: queued })
    const { run } = surface(a.remote)
    expect(await run("thread_create", { device: "studio", prompt: "build it" })).toMatchObject({
      kind: "ok",
      thread: "dur-new-on-b",
      prompt: { delivery: { kind: "follow_up" } },
    })
  })
})

// #14363 review M1: a first prompt the target ADMITTED to its follow-up queue (a follow_up to a busy thread, an auto send
// while the thread waits on a question) runs after what it waits on. The create answers ok with that delivery at once,
// never prompt_not_started with a resend that would deliver it twice.
describe("thread_create whose first prompt the thread admitted to its queue", () => {
  // A create that waited for the start would hold the call for this long and miss the test's own timeout.
  const LONG_WAIT_MS = 60_000

  test("#given the live thread here runs a turn #when thread_create opens it with a follow_up prompt #then ok at once, the prompt queued and taken once", async () => {
    const a = account()
    const { run, enqueuedRequests } = surface(a.remote, { firstPromptWaitMs: LONG_WAIT_MS, localDrainsIn: "mid_turn" })
    const result = (await run("thread_create", {
      thread: "dur-local",
      prompt: "after this",
      delivery: "follow_up",
    })) as {
      prompt?: { delivery?: { waiting_on?: unknown } }
    }
    expect(result).toMatchObject({ kind: "ok", deduplicated: true, prompt: { delivery: { kind: "follow_up" } } })
    expect(result.prompt?.delivery?.waiting_on).toBeUndefined()
    expect(enqueuedRequests("dur-local")).toHaveLength(1)
  })

  test("#given the live thread here waits on a question #when thread_create opens it with a prompt #then ok at once, the prompt queued waiting on that approval", async () => {
    const a = account()
    const { run } = surface(a.remote, { firstPromptWaitMs: LONG_WAIT_MS, localDrainsIn: "waiting_question" })
    expect(await run("thread_create", { thread: "dur-local", prompt: "after the answer" })).toMatchObject({
      kind: "ok",
      deduplicated: true,
      prompt: { delivery: { kind: "follow_up", waiting_on: { kind: "approval" } } },
    })
  })

  test("#given the live thread on b runs a turn #when thread_create opens it with a follow_up prompt #then ok, the prompt queued on b", async () => {
    const a = account({ engine: { ...ENGINE, streaming: true, currentTurnId: "turn-b" } })
    const { run } = surface(a.remote)
    expect(
      await run("thread_create", { thread: "dur-on-b", prompt: "after this", delivery: "follow_up" }),
    ).toMatchObject({ kind: "ok", deduplicated: true, prompt: { delivery: { kind: "follow_up" } } })
  })

  // #14363 delta review L1: b stored the prompt for a session its host parked and wakes it with the delivery, as a
  // thread_send to it answers. The create answers that same state, never prompt_not_started with a resend that would
  // wake the session with two copies.
  test("#given b parked the thread its listing reads live #when thread_create opens it with a prompt, twice under one key #then ok, the prompt queued waiting on b's wake with a do-not-resend next_action, and one wake carries it", async () => {
    const a = account({ live: [], unlistedReason: "route_unlisted", wakeFeature: true })
    const { run } = surface(a.remote)
    const args = { thread: "dur-on-b", prompt: "carry on", idempotency_key: "create-wake-1" }
    const first = await run("thread_create", args)
    expect(first).toMatchObject({
      kind: "ok",
      deduplicated: true,
      prompt: { delivery: { kind: "follow_up", waiting_on: { kind: "wake", device: "b" } } },
    })
    expect((first as { prompt?: { next_action?: string } }).prompt?.next_action).toEqual(
      expect.stringContaining("thread_read"),
    )
    expect(await run("thread_create", args)).toEqual(first)
    expect(a.sent.filter((entry) => entry.via === "wake")).toHaveLength(1)
  })

  // #14941 (senpi#7138): b's engine-turn cap stops the turn the prompt would start, so it runs only when a person sends a
  // message or resumes the thread. The create answers that wait by name with a next_action not to resend.
  test("#given b's engine-turn cap holds the prompt #when thread_create opens the thread with it, twice under one key #then ok, the prompt queued waiting on the cap with a do-not-resend next_action naming the thread", async () => {
    const cap = { reason: "cap-per-resume-window", count: 8 }
    const a = account({
      admitOutcome: {
        kind: "ok",
        response: {
          type: "response",
          id: null,
          command: "admit_external_message",
          success: true,
          data: { kind: "held", turnId: "8", engineTurnCap: cap },
        },
      },
    })
    const { run } = surface(a.remote)
    const args = { thread: "dur-on-b", prompt: "carry on", idempotency_key: "create-cap-1" }
    const first = await run("thread_create", args)
    expect(first).toMatchObject({
      kind: "ok",
      prompt: { delivery: { kind: "follow_up", waiting_on: { kind: "engine_turn_cap", ...cap, device: "b" } } },
    })
    const next = (first as { prompt?: { next_action?: string } }).prompt?.next_action
    expect(next).toEqual(expect.stringContaining("dur-on-b"))
    expect(next).toEqual(expect.stringContaining("thread_read"))
    expect(await run("thread_create", args)).toEqual(first)
  })

  test("#given the live thread on b waits on a question #when thread_create opens it with a prompt #then ok, the prompt queued waiting on that approval on b", async () => {
    const a = account({
      engine: {
        ...ENGINE,
        streaming: true,
        currentTurnId: "turn-b",
        pendingQuestions: [{ id: "q-1", kind: "permission" }],
      },
    })
    const { run } = surface(a.remote)
    expect(
      await run("thread_create", { thread: "dur-on-b", prompt: "after the answer", delivery: "follow_up" }),
    ).toMatchObject({
      kind: "ok",
      deduplicated: true,
      prompt: { delivery: { kind: "follow_up", waiting_on: { kind: "approval", device: "b" } } },
    })
  })
})

// #14335 / #14289: a create that opens a thread live already answered `deduplicated` from placement and returned
// before its prompt was sent: ok, with the prompt dropped. The prompt goes to the live thread and the create answers
// its real delivery, or fails prompt_not_started.
describe("thread_create naming a thread that is live already, with a prompt", () => {
  test("#given b runs the thread #when thread_create opens it with a prompt #then nothing is opened, the prompt is admitted on b once, and the create answers its delivery", async () => {
    const a = account()
    const { run } = surface(a.remote)
    const result = await run("thread_create", { thread: "dur-on-b", prompt: "carry on" })
    expect(result).toMatchObject({
      kind: "ok",
      thread: "dur-on-b",
      deduplicated: true,
      prompt: { delivery: { kind: "new_turn" } },
    })
    expect(types(a.sent).filter((type) => type === "open_session")).toEqual([])
    expect(types(a.sent).filter((type) => type === "admit_external_message")).toHaveLength(1)
  })

  test("#given a thread live here that does not drain #when thread_create opens it with a prompt #then the prompt is taken once and the create fails prompt_not_started, never ok with the prompt dropped", async () => {
    const a = account()
    const { run, openSession, enqueuedRequests } = surface(a.remote)
    expect(await run("thread_create", { thread: "dur-local", prompt: "carry on" })).toMatchObject({
      kind: "error",
      error: { code: "prompt_not_started", details: { thread: "dur-local", state: "queued" } },
    })
    expect(openSession).not.toHaveBeenCalled()
    expect(enqueuedRequests("dur-local")).toHaveLength(1)
  })
})

// The owner's live lost-prompt case: thread_create({ ..., message: "<brief>" }) answered ok with no prompt and no error,
// because an unknown field was dropped silently. `message` is now thread_create's alias of `prompt` (#15073), so the
// brief runs; a field a tool does not take is still refused, naming it and the field meant.
describe("thread tool fields the tool does not take", () => {
  test("#given a create that passes its brief as message #when created here and on another device #then the brief is delivered as the prompt, never dropped", async () => {
    const a = account()
    const { run } = surface(a.remote)
    const here = await run("thread_create", { name: "misnamed-here", message: "build it" })
    const there = await run("thread_create", { name: "misnamed-there", device: "studio", message: "build it" })
    for (const result of [here, there]) {
      expect(result).toMatchObject({ kind: "ok" })
      expect((result as { prompt?: unknown }).prompt).not.toBeNull()
    }
  })

  test("#given a create with a name and no prompt #when created #then the result says prompt null: nothing was sent", async () => {
    const a = account()
    const { run } = surface(a.remote)
    expect(await run("thread_create", { name: "no-prompt-here" })).toMatchObject({ kind: "ok", prompt: null })
    expect(await run("thread_create", { name: "no-prompt-there", device: "studio" })).toMatchObject({
      kind: "ok",
      prompt: null,
    })
  })

  test("#given a send with a field thread_send does not take #when sent #then invalid_arguments names the field and nothing is delivered", async () => {
    const a = account()
    const { run, enqueuedFor } = surface(a.remote)
    expect(await run("thread_send", { thread: "dur-local", message: "hi", priority: "high" })).toMatchObject({
      kind: "error",
      error: { code: "invalid_arguments", details: { field: "priority" } },
    })
    expect(await run("thread_send", { thread: "dur-local", prompt: "hi" })).toMatchObject({
      kind: "error",
      error: { code: "invalid_arguments", details: { field: "prompt", suggestion: "message" } },
    })
    expect(enqueuedFor("dur-local")).toBe(0)
  })
})
