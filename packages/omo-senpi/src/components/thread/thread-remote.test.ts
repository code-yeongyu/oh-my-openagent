import { Database } from "bun:sqlite"
import { afterEach, describe, expect, test } from "bun:test"
import { COMMAND_UNCERTAIN_REASONS } from "../../../../device-service-core/src/local-api/vocabulary"
import type { ThreadToolResult } from "./contracts"
import type { RemoteSessionRow } from "./remote/ports"
import { gatewayDatabasePath } from "./gateway/paths"
import { type ThreadHostSession } from "./tools"
import { B_FILE, B_ROW, comparable, createRemoteThreadFixture } from "./thread-remote-fixture"

const { account, surface, cleanup } = createRemoteThreadFixture()
afterEach(cleanup)

describe("thread_set_model on another device", () => {
  test("#given a thread on b #when thread_set_model names it #then the model is matched against b's own list and set_model goes to b's session, with nothing changed on this device", async () => {
    const a = account()
    const { run } = surface(a.remote)
    const result = await run("thread_set_model", { thread: "dur-on-b", model: "opus" })
    expect(result).toEqual({
      kind: "ok",
      thread: "dur-on-b",
      model: { provider: "anthropic", id: "claude-opus" },
      model_switch: "applied",
      in_effect: { model: { provider: "anthropic", id: "claude-opus" }, thinking_level: "off" },
      device: "b",
    })
    expect(a.sent.map((entry) => [entry.via, entry.device, entry.session, entry.rpc])).toEqual([
      ["session", "b", "rk-on-b", { type: "get_available_models", sessionId: "rk-on-b" }],
      [
        "session",
        "b",
        "rk-on-b",
        {
          type: "set_model",
          sessionId: "rk-on-b",
          provider: "anthropic",
          modelId: "claude-opus",
          scope: "session",
          effectId: expect.stringMatching(/^set_model:[0-9a-f]{40}$/),
        },
      ],
      ["session", "b", "rk-on-b", { type: "get_state", sessionId: "rk-on-b" }],
    ])
  })

  test("#14939 #given b parks the switch and the reply to it is lost #when thread_set_model repeats under the same idempotency key #then the repeat answers the pending outcome and b took the switch once", async () => {
    const a = account({ parksModelSwitch: true, setModelLosesReply: 1 })
    const { run } = surface(a.remote)
    const args = { thread: "dur-on-b", model: "opus:high", idempotency_key: "switch-1" }
    expect(await run("thread_set_model", args)).toMatchObject({
      kind: "error",
      error: { code: "idempotency_uncertain" },
    })
    expect(await run("thread_set_model", args)).toEqual({
      kind: "ok",
      thread: "dur-on-b",
      device: "b",
      model: { provider: "anthropic", id: "claude-opus" },
      model_switch: "after_compaction",
      in_effect: { model: { provider: "openai", id: "gpt-6" }, thinking_level: "off" },
      pending: {
        model: { provider: "anthropic", id: "claude-opus" },
        thinking_level: "high",
        thinking_level_sent: false,
      },
    })
    const effects = a.sent
      .filter((entry) => entry.rpc?.["type"] === "set_model")
      .map((entry) => entry.rpc?.["effectId"])
    expect(effects).toHaveLength(2)
    expect(typeof effects[0]).toBe("string")
    expect(effects[1]).toBe(effects[0])
    expect(a.modelSwitches()).toBe(1)
  })

  test("#given b refuses the command #when thread_set_model targets b's thread #then the refusal is typed and set_model is never sent", async () => {
    const a = account({ refuse: "capability_missing" })
    const { run } = surface(a.remote)
    const result = await run("thread_set_model", { thread: "dur-on-b", model: "opus" })
    expect(result).toMatchObject({ kind: "error", error: { code: "scope_denied" } })
    expect(a.sent.map((entry) => entry.rpc?.["type"])).toEqual(["get_available_models"])
  })
})

describe("thread_set_reasoning on another device", () => {
  test.each([undefined, "session", "turn"] as const)(
    "#given a thread on b #when thread_set_reasoning runs with scope %s #then set_thinking_level goes to b's session scoped to that session, never to b's remembered level for the model",
    async (scope) => {
      const a = account()
      const { run } = surface(a.remote)
      const result = await run("thread_set_reasoning", {
        thread: "dur-on-b",
        level: "high",
        ...(scope === undefined ? {} : { scope }),
      })
      expect(result).toMatchObject({ kind: "ok", thread: "dur-on-b", level: "high", scope: scope ?? "session" })
      expect(a.sent.map((entry) => [entry.via, entry.device, entry.session, entry.rpc])).toEqual([
        ["session", "b", "rk-on-b", { type: "set_thinking_level", sessionId: "rk-on-b", level: "high", scope: "turn" }],
      ])
    },
  )
})

describe("SC-R8: from this device on another (create, list, open, status, prompt, abort, fork)", () => {
  test("#given no session on device b #when thread_create names device b #then one attach-less open_session goes to b's engine endpoint and the thread is b's", async () => {
    const a = account()
    const { run, openSession } = surface(a.remote)
    const result = await run("thread_create", { device: "studio", name: "fresh" })
    expect(result).toMatchObject({ kind: "ok", thread: "dur-new-on-b", device: "b", name: "fresh" })
    expect(a.sent.map((entry) => [entry.via, entry.device, entry.rpc?.["type"]])).toEqual([
      ["endpoint", "b", "open_session"],
      ["session", "b", "set_session_name"],
    ])
    expect(openSession).not.toHaveBeenCalled()
    // #13414 4c: the account is read through the one remote client, never the session port. One device list names this
    // device and finds b; the open's own online check reads it once more until sessions.open learns offline from its reply.
    expect(a.accountReads).toEqual(["service.status", "devices.list", "devices.list"])
  })

  test("#given a thread on b #when thread_list runs with or without all_scope #then both list this device's thread and b's thread with its device (the merged account list)", async () => {
    const a = account()
    const { run } = surface(a.remote)
    for (const args of [{ all_scope: true }, {}]) {
      const listed = await run("thread_list", args)
      expect(
        listed.kind === "ok" &&
          "threads" in listed &&
          listed.threads.map((thread) => [thread.thread, thread.device ?? "here"]),
      ).toEqual([
        ["dur-local", "here"],
        ["dur-on-b", "b"],
      ])
    }
  })

  test.each([
    ["plan_required", "relay_requires_paid_plan"],
    ["connecting", "device_unavailable"],
    ["signed_out", "absent"],
    ["disabled", "absent"],
  ] as const)(
    "#given the device service reads %s #when a plain thread_list runs #then remote_unavailable is %s (a relay that is not set up is no error)",
    async (plan, named) => {
      const expected = named === "absent" ? undefined : named
      const { run } = surface(account({ plan }).remote)
      const listed = await run("thread_list", {})
      expect(listed.kind === "ok" && "threads" in listed && listed.remote_unavailable).toBe(expected ?? undefined)
    },
  )

  test("#given the account roster fails #when thread_list runs #then the threads stay merged and remote_unavailable names the missing devices, never a silent drop", async () => {
    const { run } = surface(account({ devicesFail: true }).remote)
    const listed = await run("thread_list", {})
    expect(listed).toMatchObject({ kind: "ok", remote_unavailable: "devices_unavailable" })
    expect(listed.kind === "ok" && "threads" in listed && listed.threads.map((t) => t.thread)).toEqual([
      "dur-local",
      "dur-on-b",
    ])
    expect("devices" in listed).toBe(false)
  })

  test.each([
    ["throws", "device_service_unavailable"],
    ["unknown", "device_unavailable"],
  ] as const)(
    "#given this device's own id read %s #when thread_list runs #then it answers the local threads with remote_unavailable, never a failed call or this device's rows as another device's",
    async (selfDevice, unavailable) => {
      const own = { ...B_ROW, device: "here", session_id: "rk-here-other", durable_id: "dur-here-other" }
      const { run } = surface(account({ selfDevice, rows: [B_ROW, own] }).remote)
      for (const args of [{}, { all_scope: true }]) {
        const listed = await run("thread_list", args)
        expect(listed).toMatchObject({ kind: "ok", remote_unavailable: unavailable })
        expect(listed.kind === "ok" && "threads" in listed && listed.threads.map((t) => t.thread)).toEqual([
          "dur-local",
        ])
      }
    },
  )

  test("#given an ended thread on b #when thread_list runs #then it is listed resumable, as every other path reports an ended row, never live", async () => {
    const a = account({ rowState: "ended" })
    const { run } = surface(a.remote)
    const listed = await run("thread_list", {})
    expect(listed.kind === "ok" && "threads" in listed && listed.threads.find((t) => t.device === "b")).toMatchObject({
      thread: "dur-on-b",
      status: "resumable",
    })
  })

  test("#given b did not answer and the account listing serves b's rows from the relay's cache #when thread_list runs #then those rows are not live: a snapshot of an unreachable device is no liveness check (#14043)", async () => {
    const a = account({ rows: [{ ...B_ROW, source: "cache" }], incomplete: ["b"] })
    const { run } = surface(a.remote)
    const listed = await run("thread_list", { all_scope: true })
    expect(listed.kind === "ok" && "threads" in listed && listed.threads.find((t) => t.device === "b")).toMatchObject({
      thread: "dur-on-b",
      status: "resumable",
    })
  })

  test("#given b answered live #when thread_list runs #then its idle row stays live", async () => {
    const a = account({ rows: [{ ...B_ROW, source: "live" }] })
    const { run } = surface(a.remote)
    const listed = await run("thread_list", {})
    expect(listed.kind === "ok" && "threads" in listed && listed.threads.find((t) => t.device === "b")).toMatchObject({
      status: "live",
    })
  })

  test("#given b lists a session with an empty title #when thread_list runs #then the row carries a derived label (its folder's name), never an empty name (#14043)", async () => {
    const a = account({ rows: [{ ...B_ROW, title: "" }] })
    const { run } = surface(a.remote)
    const listed = await run("thread_list", {})
    expect(listed.kind === "ok" && "threads" in listed && listed.threads.find((t) => t.device === "b")?.name).toBe("b")
  })

  test("#given the account's devices, one of them not answering this listing round and one offline #when thread_list runs #then devices names each with its metadata and listing state, and the unanswered device is incomplete, not silently absent", async () => {
    const a = account({
      incomplete: ["c"],
      rosterWithoutSelf: true,
      devices: [
        {
          device: "c",
          label: "laptop",
          online: true,
          platform: "darwin",
          kind: "desktop",
          last_seen_ms: 1_700_000_000_000,
        },
        { device: "d", label: "old box", online: false, platform: "linux", kind: "cli", last_seen_ms: null },
      ],
    })
    const { run } = surface(a.remote)
    const listed = await run("thread_list", {})
    expect(listed.kind === "ok" && "devices" in listed && listed.devices).toEqual([
      {
        device: "here",
        name: "this mac",
        platform: process.platform,
        online: true,
        last_seen: null,
        this_device: true,
        listing: "listed",
        host_counts: { answered: 1, unanswered: 0 },
        threads: 1,
      },
      {
        device: "b",
        name: "studio",
        online: true,
        last_seen: null,
        this_device: false,
        listing: "listed",
        host_counts: null,
        threads: 1,
      },
      {
        device: "c",
        name: "laptop",
        platform: "darwin",
        kind: "desktop",
        online: true,
        last_seen: "2023-11-14T22:13:20.000Z",
        this_device: false,
        listing: "incomplete",
        listing_cause: "no_answer",
        listing_next_action: expect.any(String),
        host_counts: null,
        threads: 0,
      },
      {
        device: "d",
        name: "old box",
        platform: "linux",
        kind: "cli",
        online: false,
        last_seen: null,
        this_device: false,
        listing: "offline",
        host_counts: null,
        threads: 0,
      },
    ])
  })

  test("#given three devices whose listing did not finish for different reasons #when thread_list runs #then each incomplete row names its own cause and next action: a slow-but-answering device, a silent one and a page-capped one never read the same (#15258)", async () => {
    const roster = (device: string) => ({ device, label: device, online: true, last_seen_ms: null })
    const a = account({
      devices: [roster("slow"), roster("silent"), roster("big")],
      rows: [
        B_ROW,
        { ...B_ROW, device: "slow", session_id: "rk-slow", durable_id: "dur-on-slow", source: "live" },
        // A cached row of the silent device is the relay's snapshot, no sign the device answered this round.
        { ...B_ROW, device: "silent", session_id: "rk-silent", durable_id: "dur-on-silent", source: "cache" },
        { ...B_ROW, device: "big", session_id: "rk-big", durable_id: "dur-on-big", source: "live" },
      ],
      incomplete: ["slow", "silent", "big"],
      states: { b: "answered", slow: "timed_out", silent: "timed_out", big: "page_cap" },
    })
    const { run } = surface(a.remote)
    const listed = await run("thread_list", { all_scope: true })
    const devices = listed.kind === "ok" && "devices" in listed ? (listed.devices ?? []) : []
    const row = (device: string) => devices.find((entry) => entry.device === device)
    expect(row("b")).toMatchObject({ listing: "listed" })
    expect(row("b")).not.toHaveProperty("listing_cause")
    expect(row("slow")).toMatchObject({ listing: "incomplete", listing_cause: "slow", threads: 1 })
    expect(row("silent")).toMatchObject({ listing: "incomplete", listing_cause: "no_answer" })
    expect(row("big")).toMatchObject({ listing: "incomplete", listing_cause: "row_cap", threads: 1 })
    const actions = ["slow", "silent", "big"].map((device) => row(device)?.listing_next_action)
    for (const action of actions) expect(typeof action === "string" && action.length > 0).toBe(true)
    expect(new Set(actions).size).toBe(3)
  })

  test("#given this device's service holds other devices' answers (service_degraded, streams_not_ready) #when thread_list runs #then a device that did not finish is marked local_relay_not_ready, a device that answered is listed, and another degraded cause still lists no other device (#15128)", async () => {
    const roster = (device: string) => ({ device, label: device, online: true, last_seen_ms: null })
    const listDevices = async (statusDetail: string) => {
      const a = account({
        plan: "service_degraded",
        statusDetail,
        devices: [roster("held")],
        rows: [B_ROW],
        incomplete: ["held"],
        states: { b: "answered", held: "timed_out" },
      })
      return await surface(a.remote).run("thread_list", { all_scope: true })
    }
    const listed = await listDevices("streams_not_ready")
    const devices = listed.kind === "ok" && "devices" in listed ? (listed.devices ?? []) : []
    expect(devices.find((entry) => entry.device === "b")).toMatchObject({ listing: "listed" })
    const held = devices.find((entry) => entry.device === "held")
    expect(held).toMatchObject({ listing: "incomplete", listing_cause: "local_relay_not_ready" })
    expect(await listDevices("inbox_stalled")).toMatchObject({ kind: "ok", remote_unavailable: "device_unavailable" })
  })

  test("#given an ended thread on b this device never held #when thread_create names it by id #then b names the session file for its id and opens that file, never the listed folder; no device is passed or needed (#14170)", async () => {
    const a = account({ rowState: "ended" })
    const { run } = surface(a.remote)
    expect(await run("thread_create", { thread: "dur-on-b" })).toMatchObject({
      kind: "ok",
      thread: "dur-on-b",
      device: "b",
      deduplicated: false,
    })
    // The reopen then sets the thread's name on the session it located (#14274), a session command. The open names the
    // folder b's find_session reports beside the file, so b's engine never probes the file's path (#14296).
    expect(a.sent.filter((entry) => entry.via === "endpoint")).toEqual([
      { via: "endpoint", device: "b", rpc: { type: "find_session", durableSessionId: "dur-on-b" } },
      {
        via: "endpoint",
        device: "b",
        rpc: {
          type: "open_session",
          retain_on_disconnect: true,
          sessionPath: B_FILE,
          cwd: B_ROW.project,
          context: { approvals: "refuse" },
        },
      },
    ])
  })

  test("#given b is offline and the listing serves b's thread from the relay's cache #when thread_create names it by id #then it is refused device_offline, never answered ok as already live, and nothing reaches b (#14043)", async () => {
    const a = account({ online: false, rows: [{ ...B_ROW, source: "cache" }], incomplete: ["b"] })
    const { run } = surface(a.remote)
    expect(await run("thread_create", { thread: "dur-on-b" })).toMatchObject({
      kind: "error",
      error: { code: "device_offline" },
    })
    expect(a.sent).toEqual([])
  })

  test("#given b is offline and its thread's row is ended #when thread_create reopens it by id #then device_offline names b by id and by name, through the module's device resolution (#14305)", async () => {
    const a = account({ online: false, rowState: "ended" })
    const { run } = surface(a.remote)
    expect(await run("thread_create", { thread: "dur-on-b" })).toMatchObject({
      kind: "error",
      error: { code: "device_offline", details: { device: "b", device_name: "studio" } },
    })
    expect(a.sent).toEqual([])
  })

  test("#given b answered again but its row still came from the cache #when thread_create names it by id #then b is asked which file carries its id and opens that file, as for an ended thread (#14043, #14170)", async () => {
    const a = account({ rows: [{ ...B_ROW, source: "cache" }] })
    const { run } = surface(a.remote)
    expect(await run("thread_create", { thread: "dur-on-b" })).toMatchObject({
      kind: "ok",
      thread: "dur-on-b",
      device: "b",
      deduplicated: false,
    })
    expect(
      a.sent
        .filter((entry) => entry.via === "endpoint")
        .map((entry) => [entry.via, entry.device, entry.rpc?.["type"], entry.rpc?.["sessionPath"]]),
    ).toEqual([
      ["endpoint", "b", "find_session", undefined],
      ["endpoint", "b", "open_session", B_FILE],
    ])
  })

  test("#given a thread on b, listed as relayd lists it (path = its folder) #when it is closed and then reopened by id #then the close takes it off live, the reopen opens the file the close's unload named, never the folder, and the next send reaches the reopened session (#14170)", async () => {
    const a = account({ rows: [B_ROW] })
    const { run } = surface(a.remote)
    expect(await run("thread_close", { thread: "dur-on-b" })).toMatchObject({ kind: "ok", closed: true })
    const listed = await run("thread_list", { all_scope: true })
    expect(listed.kind === "ok" && "threads" in listed && listed.threads.find((t) => t.device === "b")).toMatchObject({
      thread: "dur-on-b",
      status: "resumable",
    })
    expect(await run("thread_create", { thread: "dur-on-b" })).toMatchObject({
      kind: "ok",
      thread: "dur-on-b",
      device: "b",
      deduplicated: false,
    })
    expect(
      a.sent
        .filter((entry) => entry.via === "endpoint")
        .map((entry) => [entry.rpc?.["type"], entry.rpc?.["sessionPath"]]),
    ).toEqual([["open_session", B_FILE]])
    // The next op after that ok, while b's listing still names the closed session's key: it reaches the session b reopened,
    // never answers not_resumable.
    expect(await run("thread_send", { thread: "dur-on-b", message: "still there?" })).toMatchObject({
      kind: "ok",
      thread: "dur-on-b",
      delivery: { kind: "new_turn" },
    })
    expect(
      a.sent.filter((entry) => entry.rpc?.["type"] === "admit_external_message").map((entry) => entry.session),
    ).toEqual(["dur-on-b"])
  })

  test("#given b reopens a thread's file but cannot name the reopened session #when thread_create reopens it #then not_resumable, never an ok for a session nothing can reach (#14170)", async () => {
    const a = account({ rowState: "ended", relayKeys: new Map() })
    const { run } = surface(a.remote)
    expect(await run("thread_create", { thread: "dur-on-b" })).toMatchObject({
      kind: "error",
      error: { code: "not_resumable", details: { device: "b", reason: "session_not_found" } },
    })
    expect(a.sent.filter((entry) => entry.rpc?.["type"] === "admit_external_message")).toEqual([])
  })

  test.each([
    ["predates find_session", "none", "unsupported"],
    ["holds no file for the id", {}, "not_found"],
    ["holds two files for the id", { "dur-on-b": ["/b/one.jsonl", "/b/two.jsonl"] as const }, "ambiguous_target"],
  ] as const)(
    "#given b's closed thread and b's engine %s #when thread_create reopens it #then the typed refusal names b, and no open is sent (#14170)",
    async (_engine, sessionFiles, code) => {
      const a = account({ rows: [{ ...B_ROW, state: "ended" }], sessionFiles })
      const { run } = surface(a.remote)
      expect(await run("thread_create", { thread: "dur-on-b" })).toMatchObject({
        kind: "error",
        error: { code, details: { device: "b", thread: "dur-on-b" } },
      })
      expect(a.sent.filter((entry) => entry.rpc?.["type"] === "open_session")).toEqual([])
    },
  )

  test("#given b's primary engine predates find_session and another engine b lists serves it #when thread_create reopens b's closed thread #then the file is found on that engine, the primary is asked once, and the open goes to b's primary (#14271)", async () => {
    const a = account({
      rows: [{ ...B_ROW, state: "ended" }],
      engines: { keys: ["primary", "shard"], serving: ["shard"], primary: "primary" },
    })
    const { run } = surface(a.remote)
    expect(await run("thread_create", { thread: "dur-on-b" })).toMatchObject({ kind: "ok", thread: "dur-on-b" })
    const finds = a.sent.filter((entry) => entry.rpc?.["type"] === "find_session").map((entry) => entry.endpoint)
    // The primary is named by key and was already asked; the fallback never asks it a second time (#14271 review L2).
    expect(finds).toEqual([undefined, "shard"])
    const opens = a.sent.filter((entry) => entry.rpc?.["type"] === "open_session")
    expect(opens.map((entry) => [entry.endpoint, entry.rpc?.["sessionPath"]])).toEqual([[undefined, B_FILE]])
  })

  test("#given b names its primary last and the serving engine is listed first #when thread_create reopens b's closed thread #then the primary is skipped by its key and the first-listed engine is asked (#14271 review M1)", async () => {
    const a = account({
      rows: [{ ...B_ROW, state: "ended" }],
      engines: { keys: ["shard", "other", "primary"], serving: ["shard"], primary: "primary" },
    })
    const { run } = surface(a.remote)
    expect(await run("thread_create", { thread: "dur-on-b" })).toMatchObject({ kind: "ok", thread: "dur-on-b" })
    const finds = a.sent.filter((entry) => entry.rpc?.["type"] === "find_session").map((entry) => entry.endpoint)
    // The primary is last, so skipping keys[0] would skip the serving shard; the primary is skipped by its key instead.
    expect(finds).toEqual([undefined, "shard", "other"])
    const opens = a.sent.filter((entry) => entry.rpc?.["type"] === "open_session")
    expect(opens.map((entry) => [entry.endpoint, entry.rpc?.["sessionPath"]])).toEqual([[undefined, B_FILE]])
  })

  test("#given an engine of another agent dir answers none before the serving engine #when thread_create reopens b's closed thread #then the none is passed over and the file is found on the serving engine (#14271 review M2)", async () => {
    const a = account({
      rows: [{ ...B_ROW, state: "ended" }],
      engines: { keys: ["primary", "other", "shard"], serving: ["shard"], primary: "primary", none: ["other"] },
    })
    const { run } = surface(a.remote)
    expect(await run("thread_create", { thread: "dur-on-b" })).toMatchObject({ kind: "ok", thread: "dur-on-b" })
    const finds = a.sent.filter((entry) => entry.rpc?.["type"] === "find_session").map((entry) => entry.endpoint)
    expect(finds).toEqual([undefined, "other", "shard"])
    const opens = a.sent.filter((entry) => entry.rpc?.["type"] === "open_session")
    expect(opens.map((entry) => [entry.endpoint, entry.rpc?.["sessionPath"]])).toEqual([[undefined, B_FILE]])
  })

  test("#given an engine b lists before the serving one does not answer find_session #when thread_create reopens b's closed thread #then the search passes it over and finds the file on the serving engine (#14271 review L1)", async () => {
    const a = account({
      rows: [{ ...B_ROW, state: "ended" }],
      engines: { keys: ["primary", "slow", "shard"], serving: ["shard"], primary: "primary", timingOut: ["slow"] },
    })
    const { run } = surface(a.remote)
    expect(await run("thread_create", { thread: "dur-on-b" })).toMatchObject({ kind: "ok", thread: "dur-on-b" })
    const finds = a.sent.filter((entry) => entry.rpc?.["type"] === "find_session").map((entry) => entry.endpoint)
    expect(finds).toEqual([undefined, "slow", "shard"])
    const opens = a.sent.filter((entry) => entry.rpc?.["type"] === "open_session")
    expect(opens.map((entry) => [entry.endpoint, entry.rpc?.["sessionPath"]])).toEqual([[undefined, B_FILE]])
  })

  test("#given every engine b lists gives a non-answer #when thread_create reopens b's closed thread #then unsupported says an engine did not answer and to retry, never that no engine can find it (#14271 review L1)", async () => {
    const a = account({
      rows: [{ ...B_ROW, state: "ended" }],
      engines: { keys: ["primary", "slow"], serving: [], primary: "primary", timingOut: ["slow"] },
    })
    const { run } = surface(a.remote)
    const result = await run("thread_create", { thread: "dur-on-b" })
    expect(result).toMatchObject({ kind: "error", error: { code: "unsupported" } })
    const message = result.kind === "error" ? result.error.message : ""
    expect(message).toContain("could not be asked completely")
    expect(message).toContain("Retry")
    expect(message).not.toContain("No engine on device")
    expect(a.sent.filter((entry) => entry.rpc?.["type"] === "open_session")).toEqual([])
  })

  test("#given many engines b lists #when thread_create reopens b's closed thread #then each fallback call carries a wait budget no larger than the fallback total (#14271 review L1)", async () => {
    const a = account({
      rows: [{ ...B_ROW, state: "ended" }],
      engines: { keys: ["primary", "a", "b", "c", "shard"], serving: ["shard"], primary: "primary" },
    })
    const { run } = surface(a.remote)
    expect(await run("thread_create", { thread: "dur-on-b" })).toMatchObject({ kind: "ok", thread: "dur-on-b" })
    const waits = a.sent
      .filter((entry) => entry.rpc?.["type"] === "find_session" && entry.endpoint !== undefined)
      .map((entry) => entry.waitMs)
    expect(waits.length).toBeGreaterThan(0)
    for (const wait of waits) expect(wait).toBeLessThanOrEqual(15_000)
  })

  test("#given no engine b lists serves find_session #when thread_create reopens b's closed thread #then unsupported names b's primary as too old, never 'update omo' alone, and no open is sent (#14271)", async () => {
    const a = account({
      rows: [{ ...B_ROW, state: "ended" }],
      engines: { keys: ["primary", "shard"], serving: [], primary: "primary" },
    })
    const { run } = surface(a.remote)
    const result = await run("thread_create", { thread: "dur-on-b" })
    expect(result).toMatchObject({
      kind: "error",
      error: { code: "unsupported", details: { device: "b", thread: "dur-on-b", reason: "method_unclassified" } },
    })
    // b listed its engines and none served the lookup: the message says so and names the primary as older (#14271 review L3).
    const message = result.kind === "error" ? result.error.message : ""
    expect(message).toContain("No engine on device b that it lists")
    expect(message).toContain("primary engine is older")
    expect(a.sent.filter((entry) => entry.rpc?.["type"] === "open_session")).toEqual([])
  })

  test("#given b's primary predates find_session and b cannot list its engines #when thread_create reopens b's closed thread #then unsupported says the listing failed, never that no engine can find it (#14271 review L3)", async () => {
    const a = account({ rows: [{ ...B_ROW, state: "ended" }], sessionFiles: "none" })
    const { run } = surface(a.remote)
    const result = await run("thread_create", { thread: "dur-on-b" })
    expect(result).toMatchObject({ kind: "error", error: { code: "unsupported" } })
    const message = result.kind === "error" ? result.error.message : ""
    expect(message).toContain("could not list its engines")
    expect(message).not.toContain("No engine on device")
    expect(a.sent.filter((entry) => entry.rpc?.["type"] === "open_session")).toEqual([])
  })

  test("#given b's primary predates find_session and listing its engines fails #when thread_create reopens b's closed thread #then unsupported says the listing failed, never that no engine can find it (#14271 review L3)", async () => {
    const a = account({
      rows: [{ ...B_ROW, state: "ended" }],
      engines: { keys: ["primary", "shard"], serving: ["shard"], primary: "primary", listThrows: true },
    })
    const { run } = surface(a.remote)
    const result = await run("thread_create", { thread: "dur-on-b" })
    expect(result).toMatchObject({ kind: "error", error: { code: "unsupported" } })
    const message = result.kind === "error" ? result.error.message : ""
    expect(message).toContain("could not list its engines")
    expect(message).not.toContain("No engine on device")
    expect(a.sent.filter((entry) => entry.rpc?.["type"] === "open_session")).toEqual([])
  })

  // omo#14799: b's engine restarted and parked the thread (its row reads ended, nothing runs it), and this device has
  // no wake path. A read and a send each reopen it on b from its file and reach it there, never answering not_resumable.
  test("#given b restarted and parked a thread this device cannot wake #when thread_read and then thread_send name it #then b reopens it from its file, the read returns its transcript and the delivery starts a turn there (omo#14799)", async () => {
    const a = account({ rows: [{ ...B_ROW, state: "ended" }], live: [] })
    const { run } = surface(a.remote)
    const read = await run("thread_read", { thread: "dur-on-b" })
    expect(read).toMatchObject({ kind: "ok", thread: "dur-on-b" })
    expect(read.kind === "ok" && "items" in read ? read.items.length : 0).toBeGreaterThan(0)
    expect(await run("thread_send", { thread: "dur-on-b", message: "after the restart" })).toMatchObject({
      kind: "ok",
      thread: "dur-on-b",
      delivery: { kind: "new_turn" },
    })
    // One reopen, by b's own file; the second call finds the session running and opens nothing more.
    expect(
      a.sent.filter((entry) => entry.rpc?.["type"] === "open_session").map((entry) => entry.rpc?.["sessionPath"]),
    ).toEqual([B_FILE])
    expect(a.sent.filter((entry) => entry.rpc?.["type"] === "admit_external_message")).toHaveLength(1)
    expect(a.sent.filter((entry) => entry.via === "wake")).toEqual([])
  })

  // 2026-11-27: a thread this device closed was read minutes later, and the read reopened it on its holder (find_session,
  // open_session), where it ran again. A thread closed here is retired: no read or send reopens it.
  test("#given this device closed b's thread #when thread_read and thread_send name it after b parked it #then neither reopens it on b and both answer target_retired", async () => {
    const a = account({ rows: [B_ROW] })
    const { run } = surface(a.remote, { sessionsDirectory: true })
    expect(await run("thread_close", { thread: "dur-on-b" })).toMatchObject({ kind: "ok", closed: true })
    // b parked it: nothing on b runs it, as b's find_session answered (`open: false`).
    a.live.clear()
    expect(await run("thread_read", { thread: "dur-on-b" })).toMatchObject({
      kind: "error",
      error: { code: "target_retired", details: { thread: "dur-on-b", device: "b" } },
    })
    expect(await run("thread_send", { thread: "dur-on-b", message: "still there?" })).toMatchObject({
      kind: "error",
      error: { code: "target_retired", details: { thread: "dur-on-b", device: "b" } },
    })
    expect(a.sent.filter((entry) => entry.rpc?.["type"] === "open_session")).toEqual([])
  })

  test("#given b's thread was closed here and reopened elsewhere under a new relay key, while this device's listing still names the old key #when thread_send names it #then the send is delivered to the key the session runs under now, never the old one (#14179 review M1)", async () => {
    const a = account({ rows: [B_ROW], relayKeys: new Map([["dur-on-b", "rk-reopened"]]) })
    const { run } = surface(a.remote)
    expect(await run("thread_close", { thread: "dur-on-b" })).toMatchObject({ kind: "ok", closed: true })
    // Another device reopens it: b's engine now holds it under a new key; the listing here still names rk-on-b.
    a.live.add("rk-reopened")
    expect(await run("thread_send", { thread: "dur-on-b", message: "still there?" })).toMatchObject({
      kind: "ok",
      thread: "dur-on-b",
      delivery: { kind: "new_turn" },
    })
    expect(
      a.sent.filter((entry) => entry.rpc?.["type"] === "admit_external_message").map((entry) => entry.session),
    ).toEqual(["rk-reopened"])
  })

  test.each([
    ["an ended row", { state: "ended" }],
    ["a cached row", { source: "cache" }],
  ] as const)(
    "#given %s of an online b that can be woken, but b holds no session file for it #when the reopen is refused and thread_send names it next #then not_found at once, and nothing is woken or sent on b (#14184, re-probe 3)",
    async (_row, shape) => {
      // The real surface carries the wake path (relayd main): an ended row went straight to a wake b cannot do, and waited
      // out b's deadline (about 60 s). b is asked first; a session it holds no file for is answered at once.
      const a = account({ rows: [{ ...B_ROW, ...shape }], live: [], sessionFiles: {}, wakeFeature: true })
      const { run } = surface(a.remote)
      expect(await run("thread_create", { thread: "dur-on-b" })).toMatchObject({
        kind: "error",
        error: { code: "not_found" },
      })
      expect(await run("thread_send", { thread: "dur-on-b", message: "still there?" })).toMatchObject({
        kind: "error",
        error: { code: "not_found", details: { device: "b", thread: "dur-on-b" } },
      })
      expect(a.sent.filter((entry) => entry.via === "session" || entry.via === "wake")).toEqual([])
    },
  )

  // #14240: the listing still reads the thread live, but b's host parked it: a session command to it is refused
  // route_unlisted. The send asks b again and takes the path b's answer names, at most once.
  test.each(["auto", "follow_up"] as const)(
    "#given b parked a thread its listing still reads live, and this device can wake it #when thread_send (%s) names it #then b is asked again and the session is woken with the delivery, under one delivery id (#14240)",
    async (delivery) => {
      const a = account({ live: [], unlistedReason: "route_unlisted", wakeFeature: true })
      const { run } = surface(a.remote)
      expect(await run("thread_send", { thread: "dur-on-b", message: "wake up", delivery })).toMatchObject({
        kind: "ok",
        thread: "dur-on-b",
        delivery: { kind: "follow_up", waiting_on: { kind: "wake", device: "b" } },
      })
      const woken = a.sent.filter((entry) => entry.via === "wake")
      expect(woken.map((entry) => entry.session)).toEqual(["dur-on-b"])
      expect(a.sent.filter((entry) => entry.rpc?.["type"] === "find_session")).toHaveLength(1)
      const ids = a.sent
        .filter((entry) => entry.via === "wake" || entry.rpc?.["type"] === "admit_external_message")
        .map((entry) => entry.rpc?.["deliveryId"])
      expect(new Set(ids).size).toBe(1)
      // The retry's record is stamped as the first attempt's was: one hop for the whole delivery, so the chain count the
      // receiver sees does not grow across the retry.
      expect(new Set(a.hops).size).toBe(1)
      const stamped = a.sent
        .filter((entry) => entry.via === "wake" || entry.rpc?.["type"] === "admit_external_message")
        .map((entry) => entry.rpc?.["chainCount"])
      expect(new Set(stamped).size).toBe(1)
    },
  )

  test.each([["b holds no session file for it", { wakeFeature: true, sessionFiles: {} }, "not_found"]] as const)(
    "#given b parked a thread its listing still reads live, and %s #when thread_send names it #then a typed refusal from b's find_session answer after one re-ask, and nothing is woken (#14240)",
    async (_case, extra, code) => {
      const a = account({ live: [], unlistedReason: "route_unlisted", ...extra })
      const { run } = surface(a.remote)
      const result = await run("thread_send", { thread: "dur-on-b", message: "wake up" })
      expect(result).toMatchObject({
        kind: "error",
        error: { code, details: { device: "b", thread: "dur-on-b" } },
      })
      // b answered, so the refusal is its answer's, never the route_unlisted one find_session was asked to look past.
      expect(result).not.toMatchObject({ error: { details: { reason: "route_unlisted" } } })
      expect(a.sent.filter((entry) => entry.via === "wake")).toEqual([])
      expect(a.sent.filter((entry) => entry.rpc?.["type"] === "find_session")).toHaveLength(1)
    },
  )

  test("#given b parked a thread its listing still reads live, and this device cannot wake it #when thread_send names it #then b reopens it from its file after one re-ask and the delivery starts there, nothing woken (omo#14799)", async () => {
    const a = account({ live: [], unlistedReason: "route_unlisted" })
    const { run } = surface(a.remote)
    expect(await run("thread_send", { thread: "dur-on-b", message: "wake up" })).toMatchObject({
      kind: "ok",
      thread: "dur-on-b",
      delivery: { kind: "new_turn" },
    })
    expect(
      a.sent.filter((entry) => entry.rpc?.["type"] === "open_session").map((entry) => entry.rpc?.["sessionPath"]),
    ).toEqual([B_FILE])
    expect(a.sent.filter((entry) => entry.via === "wake")).toEqual([])
  })

  // #14298: the target is LIVE on b, held by an engine that is not the one its listing row names (two engines on b, the
  // thread run under another key), so b's host refuses the listed key route_unlisted. The send must reach the engine
  // that runs it, never answer queued waiting on a wake for a thread that is running.
  test.each(["auto", "follow_up"] as const)(
    "#given b's listing reads a thread live under one key while an engine of b runs it under another #when thread_send (%s) names it #then b is asked who runs it and the delivery reaches that holder at once, nothing woken (#14298)",
    async (delivery) => {
      const a = account({
        live: ["rk-held-elsewhere"],
        relayKeys: new Map([["dur-on-b", "rk-held-elsewhere"]]),
        unlistedReason: "route_unlisted",
        wakeFeature: true,
      })
      const { run } = surface(a.remote)
      const result = await run("thread_send", { thread: "dur-on-b", message: "are you there", delivery })
      expect(result).toMatchObject({ kind: "ok", thread: "dur-on-b", device: "b", delivery: { kind: "new_turn" } })
      expect(a.sent.filter((entry) => entry.via === "wake")).toEqual([])
      const admitted = a.sent.filter((entry) => entry.rpc?.["type"] === "admit_external_message")
      expect(admitted.map((entry) => entry.session)).toEqual(["rk-held-elsewhere"])
    },
  )

  test("#given an online b that refuses the reopen of its listed thread (it holds no session file) #when thread_send names that thread next #then not_found at once, as the refused reopen said, and no session command waits on b (#14184, re-probe 2)", async () => {
    // A cached row of an online device that runs nothing under it: the reopen asks b, which holds no file; the send that
    // follows asks b again and answers at once, instead of attaching to the row's old key until b's deadline.
    const a = account({ rows: [{ ...B_ROW, source: "cache" }], live: [], sessionFiles: {} })
    const { run } = surface(a.remote)
    expect(await run("thread_create", { thread: "dur-on-b" })).toMatchObject({
      kind: "error",
      error: { code: "not_found" },
    })
    expect(await run("thread_send", { thread: "dur-on-b", message: "still there?" })).toMatchObject({
      kind: "error",
      error: { code: "not_found", details: { device: "b", thread: "dur-on-b" } },
    })
    expect(a.sent.filter((entry) => entry.via === "session" || entry.via === "wake")).toEqual([])
  })

  test("#given b's thread was closed here and then reopened from another device, while this device's listing still reads it closed #when thread_send names it #then b says it runs, and the send is delivered to it, never refused not_resumable (#14179 review L4)", async () => {
    const a = account({ rows: [B_ROW] })
    const { run } = surface(a.remote)
    expect(await run("thread_close", { thread: "dur-on-b" })).toMatchObject({ kind: "ok", closed: true })
    // Another device reopens it: b's engine holds the session again under its key; the listing here has not moved.
    a.live.add(B_ROW.session_id)
    expect(await run("thread_send", { thread: "dur-on-b", message: "still there?" })).toMatchObject({
      kind: "ok",
      thread: "dur-on-b",
      delivery: { kind: "new_turn" },
    })
    expect(
      a.sent.filter((entry) => entry.rpc?.["type"] === "admit_external_message").map((entry) => entry.session),
    ).toEqual([B_ROW.session_id])
  })

  // #14170 and omo#14270 (#13017): a closed session its holder lists nowhere is found by id, its file opened on the holder,
  // and a turn delivered there, whatever the file's place under the session root and whether the holder registers as a
  // `cli` daemon or as the `desktop` app that is its device's only thread host.
  test.each([
    { name: "a session file at the sessions root", bKind: undefined, folder: "" },
    { name: "a CLI TUI session file on a cli device", bKind: "cli", folder: "--home-b--/2026-11-19T02-05-00-000Z_" },
    {
      name: "a CLI TUI session file on a desktop device",
      bKind: "desktop",
      folder: "--home-b--/2026-11-19T02-05-00-000Z_",
    },
  ])(
    "#given $name that b lists nowhere #when thread_create reopens it by id and a message follows #then b names its file, that file is opened on b and the turn starts there (#14170, #14270)",
    async ({ bKind, folder }) => {
      const closed = "0195f0c2-1a2b-7c3d-8e4f-00000000d270"
      const file = `/home/b/.omo/agent/sessions/${folder}${closed}.jsonl`
      const a = account({
        ...(bKind === undefined ? {} : { bKind }),
        wakeFeature: true,
        ended: { b: { [closed]: "rk-closed" } },
        sessionFiles: { [closed]: file },
      })
      const { run } = surface(a.remote)
      // The holder's kind reaches the tools through the same device roster the reopen route reads.
      const listed = await run("thread_list", {})
      expect(listed.kind === "ok" && "devices" in listed && listed.devices?.find((d) => d.device === "b")?.kind).toBe(
        bKind,
      )
      expect(await run("thread_create", { thread: closed })).toMatchObject({
        kind: "ok",
        thread: closed,
        device: "b",
        deduplicated: false,
      })
      expect(await run("thread_send", { thread: closed, message: "still there?" })).toMatchObject({
        kind: "ok",
        thread: closed,
        delivery: { kind: "new_turn" },
      })
      expect(
        a.sent.flatMap((entry) =>
          entry.rpc?.["type"] === "open_session"
            ? [["open", entry.device, entry.rpc["sessionPath"]]]
            : entry.rpc?.["type"] === "admit_external_message"
              ? [["admit", entry.device]]
              : [],
        ),
      ).toEqual([
        ["open", "b", file],
        ["admit", "b"],
      ])
    },
  )

  test("#given b and c answer a single probe only when it is the one in flight #when a closed thread on b is reopened and sent to by its bare id #then it routes to b exactly as <device>/<thread> does, never device_unavailable", async () => {
    const closed = "0195f0c2-1a2b-7c3d-8e4f-00000000d271"
    const file = `/home/b/.omo/agent/sessions/--home-b--/2026-11-22T02-05-00-000Z_${closed}.jsonl`
    const a = account({
      wakeFeature: true,
      ended: { b: { [closed]: "rk-closed" } },
      sessionFiles: { [closed]: file },
      crowdedLookups: ["b", "c"],
    })
    const { run } = surface(a.remote)
    expect(await run("thread_create", { thread: closed })).toMatchObject({ kind: "ok", thread: closed, device: "b" })
    expect(await run("thread_send", { thread: closed, message: "still there?" })).toMatchObject({
      kind: "ok",
      thread: closed,
      delivery: { kind: "new_turn" },
    })
    expect(
      a.sent.flatMap((entry) =>
        entry.rpc?.["type"] === "open_session" || entry.rpc?.["type"] === "admit_external_message"
          ? [[entry.rpc["type"], entry.device]]
          : [],
      ),
    ).toEqual([
      ["open_session", "b"],
      ["admit_external_message", "b"],
    ])
  })

  test("#given two bare-id reads at once of closed threads on b and on c, both devices answering only a probe that is the one in flight #when both run on one port #then each finds its thread: their solo retries never overlap (#14748 review M3)", async () => {
    const onB = "0195f0c2-1a2b-7c3d-8e4f-00000000d273"
    const onC = "0195f0c2-1a2b-7c3d-8e4f-00000000d274"
    const a = account({
      wakeFeature: true,
      ended: { b: { [onB]: "rk-on-b-closed" }, c: { [onC]: "rk-on-c-closed" } },
      crowdedLookups: ["b", "c"],
    })
    const { run } = surface(a.remote)

    const [readB, readC] = await Promise.all([run("thread_read", { thread: onB }), run("thread_read", { thread: onC })])

    // A closed thread's transcript reads from its holder without reopening it (dev #14623): each read lands on its own device.
    expect(readB).toMatchObject({ kind: "ok", device: "b" })
    expect(readC).toMatchObject({ kind: "ok", device: "c" })
  })

  test("#given b lists a thread with an empty title #when it is listed and then addressed #then it is listed under its folder's name, yet resolves by its thread id only: the derived label is display-only, never an address (#14043)", async () => {
    const a = account({ rows: [{ ...B_ROW, title: "" }] })
    const { run } = surface(a.remote)
    const listed = await run("thread_list", {})
    expect(listed.kind === "ok" && "threads" in listed && listed.threads.find((t) => t.device === "b")?.name).toBe("b")
    expect(await run("thread_read", { thread: "dur-on-b" })).toMatchObject({ kind: "ok" })
    expect(await run("thread_read", { thread: "b" })).toMatchObject({ kind: "error", error: { code: "not_found" } })
  })

  test("#given a thread on b whose engine does not fork #when thread_create forks it #then the fork is refused unsupported naming b's source, and b is only asked what it can do (#13031)", async () => {
    const a = account()
    const { run } = surface(a.remote)
    expect(await run("thread_create", { fork_from: "dur-on-b" })).toMatchObject({
      kind: "error",
      error: { code: "unsupported", details: { reason: "fork_unsupported", thread: "dur-on-b", device: "b" } },
    })
    // The one read is b's capabilities (open_session_fork, senpi#7085); nothing is opened there.
    expect(a.sent.map((entry) => entry.rpc?.["type"])).toEqual(["get_protocol_info"])
  })

  test("#given b's engine answers open_session with its real envelope (ids under data) #when thread_create creates and forks on b #then the create succeeds with the durable id (data.sessionId when none is named) and the fork is refused", async () => {
    const a = account()
    const { run } = surface(a.remote)
    expect(await run("thread_create", { name: "thread-remote-230", device: "studio" })).toMatchObject({
      kind: "ok",
      thread: "dur-new-on-b",
      device: "b",
    })
    expect(await run("thread_create", { fork_from: "dur-on-b" })).toMatchObject({
      kind: "error",
      error: { code: "unsupported", details: { reason: "fork_unsupported" } },
    })
    const bare = account({ openData: { sessionId: "bmV3LXNlc3Npb24tMDAwMQ" } })
    expect(
      await surface(bare.remote).run("thread_create", { name: "thread-remote-239", device: "studio" }),
    ).toMatchObject({
      kind: "ok",
      thread: "bmV3LXNlc3Npb24tMDAwMQ",
      device: "b",
    })
  })
})

describe("A3: an existing thread is named by id or alias only; a device only to create", () => {
  test("#14477: reopening distinguishes a slow device from a device that did not answer", async () => {
    const a = account({ wakeFeature: true, lookupTimeouts: ["b"], silent: ["c"] })
    const { run } = surface(a.remote)
    const thread = "0195f0c2-1a2b-7c3d-8e4f-00000000a003"

    expect(await run("thread_create", { thread })).toMatchObject({
      kind: "error",
      error: {
        code: "device_unavailable",
        message: expect.stringMatching(/studio \(b\)[^.]*slow.*\bc did not answer/),
        next_action: expect.stringMatching(/^Retry the lookup/),
        details: {
          devices: ["b", "c"],
          device_reasons: { b: "lookup_timeout", c: "host_not_answering" },
        },
      },
    })
  })

  test("#given an id and a device #when thread_create runs #then it is invalid_arguments and nothing is sent", async () => {
    const a = account()
    const { run } = surface(a.remote)
    expect(await run("thread_create", { thread: "dur-on-b", device: "b" })).toMatchObject({
      kind: "error",
      error: { code: "invalid_arguments" },
    })
    expect(a.sent).toEqual([])
  })

  test("#given no id and no device #when thread_create runs #then the thread is created on this device exactly as before", async () => {
    const a = account()
    const { run, openSession } = surface(a.remote)
    expect(await run("thread_create", { name: "thread-remote-260" })).toMatchObject({
      kind: "ok",
      thread: "dur-created-here",
    })
    expect(openSession).toHaveBeenCalledTimes(1)
    expect(a.sent).toEqual([])
  })

  test("#given an alias held by b's thread #when a tool names the alias #then it reaches b's session; an exact id still wins over an alias spelled like a local name", async () => {
    const a = account({
      aliases: new Map([
        ["release-train", { session_id: "dur-on-b", device: "b" }],
        ["local peer", { session_id: "dur-on-b", device: "b" }],
      ]),
    })
    const { run } = surface(a.remote)
    expect(await run("thread_send", { thread: "release-train", message: "go" })).toMatchObject({
      kind: "ok",
      thread: "dur-on-b",
      device: "b",
    })
    expect(await run("thread_send", { thread: "dur-local", message: "here" })).toMatchObject({
      kind: "ok",
      thread: "dur-local",
    })
    expect(await run("thread_send", { thread: "local peer", message: "alias first" })).toMatchObject({
      kind: "ok",
      thread: "dur-on-b",
      device: "b",
    })
  })

  test("#given an alias held by another thread #when thread_create sets it #then alias_taken names the holder and nothing is created", async () => {
    const a = account({ aliases: new Map([["taken", { session_id: "dur-on-b", device: "b" }]]) })
    const { run, openSession } = surface(a.remote)
    expect(await run("thread_create", { alias: "taken" })).toMatchObject({
      kind: "error",
      error: { code: "alias_taken", details: { holder: { thread: "dur-on-b", device: "b" } } },
    })
    expect(openSession).not.toHaveBeenCalled()
  })

  test.each([
    ["its alias", "taken"],
    ["its id", "dur-on-b"],
    ["its relay key", "rk-on-b"],
  ])(
    "#given b's thread holds an alias #when thread_create opens it by %s with that same alias #then it opens and keeps the alias, not alias_taken (#12641)",
    async (_label, thread) => {
      const a = account({ aliases: new Map([["taken", { session_id: "dur-on-b", device: "b" }]]) })
      const { run } = surface(a.remote)
      expect(await run("thread_create", { thread, alias: "taken" })).toMatchObject({
        kind: "ok",
        thread: "dur-on-b",
        device: "b",
        alias: "taken",
      })
      expect(a.aliases.get("taken")).toMatchObject({ session_id: "dur-on-b" })
    },
  )

  // #14175 review L1: the holder is a session on one device, so a copy of its file on device c (same durable id) is not it.
  test("#given b's thread holds an alias and device c lists a copy with the same durable id #when thread_create opens c's copy with that alias #then it is alias_taken and nothing is opened", async () => {
    const copyOnC: RemoteSessionRow = { ...B_ROW, device: "c", session_id: "rk-copy-on-c", title: "copy on c" }
    const a = account({
      rows: [B_ROW, copyOnC],
      devices: [{ device: "c", label: "laptop", online: true }],
      aliases: new Map([["taken", { session_id: "dur-on-b", device: "b" }]]),
    })
    const { run, openSession } = surface(a.remote)
    expect(await run("thread_create", { thread: "rk-copy-on-c", alias: "taken" })).toMatchObject({
      kind: "error",
      error: { code: "alias_taken", details: { holder: { thread: "dur-on-b", device: "b" } } },
    })
    expect(openSession).not.toHaveBeenCalled()
    expect(a.sent.filter((entry) => entry.rpc?.["type"] === "open_session")).toEqual([])
  })

  test("#given b's thread holds an alias #when thread_create opens a different thread with that alias #then it is still alias_taken and nothing is opened (#12641)", async () => {
    const a = account({ aliases: new Map([["taken", { session_id: "dur-on-b", device: "b" }]]) })
    const { run, openSession } = surface(a.remote)
    expect(await run("thread_create", { thread: "dur-local", alias: "taken" })).toMatchObject({
      kind: "error",
      error: { code: "alias_taken", details: { holder: { thread: "dur-on-b", device: "b" } } },
    })
    expect(openSession).not.toHaveBeenCalled()
    expect(a.sent).toEqual([])
  })

  test("#given an alias b's thread holds #when thread_rename takes it with move_alias #then it moves in one transfer from exactly that holder and the thread's old alias is freed (#13923)", async () => {
    const a = account({ aliases: new Map([["other", { session_id: "dur-on-b", device: "b" }]]) })
    const { run } = surface(a.remote)
    expect(await run("thread_create", { alias: "mine" })).toMatchObject({ kind: "ok", alias: "mine" })
    expect(await run("thread_rename", { thread: "mine", alias: "other", move_alias: true })).toMatchObject({
      kind: "ok",
      thread: "dur-created-here",
      alias: "other",
    })
    expect(a.aliases.get("other")).toMatchObject({ session_id: "dur-created-here" })
    expect([...a.aliases.keys()]).toEqual(["other"])
    expect(a.sent).toEqual([])
  })

  test("#given the holder changes after it was read #when thread_rename moves the alias #then alias_taken names the new holder and nothing moves (#13923)", async () => {
    const a = account({
      aliases: new Map([["other", { session_id: "dur-on-b", device: "b" }]]),
      takenBeforeTransfer: { session_id: "dur-third", device: "b" },
    })
    const { run } = surface(a.remote)
    expect(await run("thread_create", { alias: "mine" })).toMatchObject({ kind: "ok", alias: "mine" })
    expect(await run("thread_rename", { thread: "mine", alias: "other", move_alias: true })).toMatchObject({
      kind: "error",
      error: { code: "alias_taken", details: { holder: { thread: "dur-third" } } },
    })
    expect(a.aliases.get("other")).toMatchObject({ session_id: "dur-third" })
    expect(a.aliases.get("mine")).toMatchObject({ session_id: "dur-created-here" })
  })

  test("#given a registry without transfers #when thread_rename asks to move an alias #then it is unsupported and nothing changes (#13923)", async () => {
    const a = account({ aliases: new Map([["other", { session_id: "dur-on-b", device: "b" }]]), noTransfer: true })
    const { run } = surface(a.remote)
    expect(await run("thread_create", { alias: "mine" })).toMatchObject({ kind: "ok", alias: "mine" })
    expect(await run("thread_rename", { thread: "mine", alias: "other", move_alias: true })).toMatchObject({
      kind: "error",
      error: { code: "unsupported" },
    })
    expect(a.aliases.get("other")).toMatchObject({ session_id: "dur-on-b" })
  })

  test("#given a free alias #when thread_create sets it and thread_rename moves it #then the alias resolves to the new thread, the old alias is freed, and a duplicate rename is alias_taken", async () => {
    const a = account({ aliases: new Map([["other", { session_id: "dur-on-b", device: "b" }]]) })
    const { run } = surface(a.remote)
    expect(await run("thread_create", { alias: "mine" })).toMatchObject({
      kind: "ok",
      thread: "dur-created-here",
      alias: "mine",
    })
    expect(await run("thread_rename", { thread: "mine", alias: "renamed" })).toMatchObject({
      kind: "ok",
      alias: "renamed",
    })
    expect([...a.aliases.keys()].sort()).toEqual(["other", "renamed"])
    expect(await run("thread_rename", { thread: "renamed", alias: "other" })).toMatchObject({
      kind: "error",
      error: { code: "alias_taken", details: { holder: { thread: "dur-on-b" } } },
    })
    expect(await run("thread_rename", { thread: "renamed" })).toMatchObject({
      kind: "error",
      error: { code: "invalid_arguments" },
    })
    expect(a.sent).toEqual([])
  })

  test("#given b's thread_read is refused because the command never reached b's engine #when it runs #then it is device_unavailable with a plain retry, not an update-omo answer", async () => {
    const a = account({ refuse: "closed" })
    const { run } = surface(a.remote)
    expect(await run("thread_read", { thread: "dur-on-b" })).toMatchObject({
      kind: "error",
      error: { code: "device_unavailable", details: { device: "b", reason: "closed" } },
    })
  })

  test("#given b's engine refuses a thread_send past its user's chain count limit #when it runs #then the refusal is typed chain_count_limit, names device b and b's own setting, never unsupported (the update-omo answer)", async () => {
    const a = account({ refuse: "chain_count_limit" })
    const { run } = surface(a.remote)
    expect(await run("thread_send", { thread: "dur-on-b", message: "next hop" })).toMatchObject({
      kind: "error",
      error: {
        code: "chain_count_limit",
        details: { device: "b", reason: "chain_count_limit", setting: "threads.chainCountLimit" },
      },
    })
  })

  // Every reason the device service can end a read-only record uncertain with, from its own vocabulary (not a copy).
  test.each(COMMAND_UNCERTAIN_REASONS.map((reason) => [reason]))(
    "#given b's thread_read ends with the relay's %s #when it runs #then the answer is a typed retry, or for an oversized transcript a typed refusal, never update-omo",
    async (reason) => {
      const a = account({ refuse: reason })
      const { run } = surface(a.remote)
      const read = await run("thread_read", { thread: "dur-on-b" })
      if (reason === "record_too_large") {
        // With the fix, record_too_large should succeed with omitted entries
        expect(read).toMatchObject({
          kind: "ok",
          messages: expect.arrayContaining([
            expect.objectContaining({ _omitted: true }),
          ]),
          truncated: true,
        })
      } else {
        // Other reasons should still result in device_unavailable error
        expect(read).toMatchObject({
          kind: "error",
          error: {
            code: "device_unavailable",
            details: { device: "b", reason },
          },
        })
        if (read.kind === "error") expect(read.error.next_action).not.toContain("Update omo")
      }
    },
  )

  test("#given device b is offline #when a tool names b's thread #then it answers device_offline and nothing is queued or sent", async () => {
    const a = account({ online: false })
    const { run, store } = surface(a.remote)
    expect(await run("thread_send", { thread: "dur-on-b", message: "x" })).toMatchObject({
      kind: "error",
      error: { code: "device_offline", details: { device: "b" } },
    })
    expect(a.sent).toEqual([])
    expect(await store.list()).toEqual([])
  })
})

describe("#12833: a name reaches a thread on another device by its title", () => {
  const titled = (device: string, session_id: string, title: string, state = "idle") => ({
    ...B_ROW,
    device,
    session_id,
    durable_id: session_id,
    title,
    state,
  })

  test("#given b lists live and ended sessions #when their names are addressed #then the live session receives the send and the ended session resolves without a live owner", async () => {
    const a = account({
      rows: [
        titled("b", "dur-on-b", "Release Train"),
        titled("here", "dur-local", "local peer"),
        titled("b", "dur-old-on-b", "stale", "ended"),
      ],
    })
    const { run } = surface(a.remote)
    expect(await run("thread_send", { thread: "release  train", message: "go" })).toMatchObject({
      kind: "ok",
      thread: "dur-on-b",
      device: "b",
    })
    expect(
      a.sent
        .filter((entry) => entry.rpc?.["type"] === "admit_external_message")
        .map((entry) => [entry.device, entry.session]),
    ).toEqual([["b", "dur-on-b"]])
    expect(await run("thread_send", { thread: "local peer", message: "here" })).toMatchObject({
      kind: "ok",
      thread: "dur-local",
    })
    expect(await run("thread_close", { thread: "stale" })).toMatchObject({
      kind: "ok",
      thread: "dur-old-on-b",
      closed: false,
    })
  })

  test("#given two devices each hold a session with the name #when a tool names it #then it is ambiguous_target listing both with their devices, and nothing is sent", async () => {
    const a = account({ rows: [titled("b", "dur-on-b", "worker"), titled("c", "dur-on-c", "Worker")] })
    const { run } = surface(a.remote)
    const result = await run("thread_send", { thread: "worker", message: "x" })
    expect(result).toMatchObject({ kind: "error", error: { code: "ambiguous_target" } })
    const candidates =
      result.kind === "error"
        ? (result.error.details?.["candidates"] as readonly { thread: string; device?: string }[])
        : []
    expect(candidates.map((candidate) => [candidate.thread, candidate.device]).sort()).toEqual([
      ["dur-on-b", "b"],
      ["dur-on-c", "c"],
    ])
    expect(a.sent).toEqual([])
  })

  test.each([["refused" as const], ["throws" as const]])(
    "#given the alias registry is down (%s) #when a tool names a local thread, a remote title or nothing #then each resolves exactly as without a registry; only an explicit alias claim is refused typed",
    async (registryDown) => {
      const a = account({
        registryDown,
        rows: [titled("b", "dur-on-b", "release train"), titled("here", "dur-local", "local peer")],
      })
      const { run, openSession } = surface(a.remote)
      expect(await run("thread_send", { thread: "local peer", message: "here" })).toMatchObject({
        kind: "ok",
        thread: "dur-local",
      })
      expect(await run("thread_send", { thread: "release train", message: "there" })).toMatchObject({
        kind: "ok",
        thread: "dur-on-b",
        device: "b",
      })
      expect(await run("thread_send", { thread: "nobody", message: "x" })).toMatchObject({
        kind: "error",
        error: { code: "not_found" },
      })
      expect(await run("thread_create", { alias: "mine" })).toMatchObject({
        kind: "error",
        error: { code: "device_unavailable" },
      })
      expect(openSession).not.toHaveBeenCalled()
    },
  )

  test("#given aliases claimed on b for a terminal-held and an rpc-host session (held by durable id; b's listing keys each by a relay key and names only its project) #when a tool names each alias from this device #then each reaches its listing row on b through b's connector key, never a false not_found or device_offline", async () => {
    // A listing row's path is the session's project directory, never its session file: the durable id is not in the row.
    const terminalRow = { ...titled("b", "sJMySZH_wlx9qQ25AU60qQ", "worker b tui"), path: "/home/b" }
    const hostRow = { ...titled("b", "JkMGhxKatogMmrmtCW-oFA", "worker b rpc"), path: "/home/b" }
    const a = account({
      rows: [terminalRow, hostRow],
      relayKeys: new Map([
        ["dur-tui-on-b", "sJMySZH_wlx9qQ25AU60qQ"],
        ["dur-rpc-on-b", "JkMGhxKatogMmrmtCW-oFA"],
      ]),
      aliases: new Map([
        ["tui-b", { session_id: "dur-tui-on-b", device: "b" }],
        ["rpc-b", { session_id: "dur-rpc-on-b", device: "b" }],
      ]),
      live: ["sJMySZH_wlx9qQ25AU60qQ", "JkMGhxKatogMmrmtCW-oFA"],
    })
    const { run } = surface(a.remote)
    expect(await run("thread_send", { thread: "tui-b", message: "go" })).toMatchObject({
      kind: "ok",
      thread: "sJMySZH_wlx9qQ25AU60qQ",
      device: "b",
    })
    expect(await run("thread_send", { thread: "rpc-b", message: "go" })).toMatchObject({
      kind: "ok",
      thread: "JkMGhxKatogMmrmtCW-oFA",
      device: "b",
    })
    expect(
      a.sent
        .filter((entry) => entry.rpc?.["type"] === "admit_external_message")
        .map((entry) => [entry.device, entry.session]),
    ).toEqual([
      ["b", "sJMySZH_wlx9qQ25AU60qQ"],
      ["b", "JkMGhxKatogMmrmtCW-oFA"],
    ])
  })

  test("#given an alias held by a thread on this device outside the caller's workspace #when thread_read and thread_send name the alias #then both reach it without all_scope, while its raw id alone stays scope_denied as before", async () => {
    const far: ThreadHostSession = {
      sessionId: "route-far",
      durableSessionId: "dur-far",
      cwd: "/thread-remote-far-workspace",
      name: "far lane",
      status: "open",
    }
    const near: ThreadHostSession = {
      sessionId: "route-local",
      durableSessionId: "dur-local",
      cwd: process.cwd(),
      name: "local peer",
      status: "open",
    }
    const a = account({ aliases: new Map([["my-far", { session_id: "dur-far", device: "here" }]]) })
    const { run } = surface(a.remote, { sessions: [near, far] })
    expect(await run("thread_read", { thread: "my-far" })).toMatchObject({ kind: "ok", thread: "dur-far" })
    expect(await run("thread_send", { thread: "my-far", message: "hi" })).toMatchObject({
      kind: "ok",
      thread: "dur-far",
    })
    expect(await run("thread_read", { thread: "dur-far" })).toMatchObject({
      kind: "error",
      error: { code: "scope_denied" },
    })
  })

  test("#given an alias whose holder b no longer lists #when a tool names it #then it is not_found naming the device while b is online, and device_offline only when b is offline", async () => {
    const gone = new Map([["stale-b", { session_id: "dur-gone", device: "b" }]])
    const online = account({ rows: [titled("b", "dur-on-b", "other")], aliases: gone })
    expect(await surface(online.remote).run("thread_send", { thread: "stale-b", message: "x" })).toMatchObject({
      kind: "error",
      error: { code: "not_found", details: { device: "b", thread: "dur-gone" } },
    })
    const offline = account({ rows: [titled("b", "dur-on-b", "other")], aliases: gone, online: false })
    expect(await surface(offline.remote).run("thread_send", { thread: "stale-b", message: "x" })).toMatchObject({
      kind: "error",
      error: { code: "device_offline", details: { device: "b" } },
    })
    expect([...online.sent, ...offline.sent]).toEqual([])
  })

  // #13539 review L1: a holder device the account's roster no longer names is not probed through the relay.
  test("#given an alias whose holder device was removed from the account #when a tool names it #then it is not_found without a locate probe to that device, while a listed device is still probed", async () => {
    const removed = account({
      rows: [titled("c", "dur-on-c", "cached")],
      aliases: new Map([["stale-c", { session_id: "dur-gone", device: "c" }]]),
      removed: ["c"],
    })
    expect(await surface(removed.remote).run("thread_send", { thread: "stale-c", message: "x" })).toMatchObject({
      kind: "error",
      error: { code: "not_found", details: { device: "c", thread: "dur-gone" } },
    })
    expect(removed.located).toEqual([])
    expect(removed.sent).toEqual([])
    const listed = account({
      rows: [titled("b", "dur-on-b", "other")],
      aliases: new Map([["stale-b", { session_id: "dur-gone", device: "b" }]]),
      relayKeys: new Map(),
    })
    expect(await surface(listed.remote).run("thread_send", { thread: "stale-b", message: "x" })).toMatchObject({
      kind: "error",
      error: { code: "not_found", details: { device: "b", thread: "dur-gone" } },
    })
    expect(listed.located).toContainEqual({ device: "b", session: "dur-gone" })
  })

  test("#given remote sessions are off on this device #when thread_list runs in the workspace scope #then the alias registry is never asked", async () => {
    const a = account({ plan: "disabled" })
    const { run } = surface(a.remote)
    expect(await run("thread_list", {})).toMatchObject({ kind: "ok" })
    expect(a.registryCalls).toEqual([])
  })

  test("#given a name held here and on many other devices #when a tool names it #then the candidate list is bounded and still names this device and others", async () => {
    const a = account({
      rows: Array.from({ length: 12 }, (_, index) => titled(`d${index}`, `dur-on-d${index}`, "local peer")),
    })
    const { run } = surface(a.remote)
    const result = await run("thread_send", { thread: "local peer", message: "x" })
    const candidates =
      result.kind === "error"
        ? (result.error.details?.["candidates"] as readonly { thread: string; device?: string }[])
        : []
    expect(result).toMatchObject({ kind: "error", error: { code: "ambiguous_target" } })
    expect(candidates.length).toBe(10)
    expect(candidates.some((candidate) => candidate.device === "here")).toBe(true)
    expect(candidates.some((candidate) => candidate.device !== "here")).toBe(true)
  })

  test("#given a thread on this device and one on b share the name #when a tool names it #then it is ambiguous_target naming both devices, never a silent pick of either", async () => {
    const a = account({ rows: [titled("b", "dur-on-b", "local peer")] })
    const { run } = surface(a.remote)
    const result = await run("thread_send", { thread: "local peer", message: "x" })
    expect(result).toMatchObject({ kind: "error", error: { code: "ambiguous_target" } })
    const candidates =
      result.kind === "error"
        ? (result.error.details?.["candidates"] as readonly { thread: string; device?: string }[])
        : []
    expect(candidates.map((candidate) => [candidate.thread, candidate.device]).sort()).toEqual([
      ["dur-local", "here"],
      ["dur-on-b", "b"],
    ])
    expect(a.sent).toEqual([])
  })
})

describe("the device service is not connected, or the alias registry is not there yet", () => {
  test("#given remote sessions turned off on this device #when a tool addresses a thread #then local names work and misses stay not_found while an explicit device operation reports unavailability", async () => {
    const a = account({ plan: "disabled" })
    const { run } = surface(a.remote)
    expect(await run("thread_send", { thread: "local peer", message: "local" })).toMatchObject({
      kind: "ok",
      thread: "dur-local",
    })
    expect(await run("thread_send", { thread: "dur-on-b", message: "remote" })).toMatchObject({
      kind: "error",
      error: { code: "not_found" },
    })
    expect(await run("thread_create", { name: "thread-remote-578", device: "b" })).toMatchObject({
      kind: "error",
      error: { code: "device_unavailable", details: { state: "disabled" } },
    })
    expect(a.sent).toEqual([])
  })

  test("#given no alias registry #when thread_create sets an alias #then the thread is created here with the alias as its local name (#13104); opening an existing thread with an alias stays device_unavailable", async () => {
    const a = account({ noRegistry: true })
    const { run, openSession } = surface(a.remote)
    expect(await run("thread_create", { alias: "x" })).toMatchObject({
      kind: "ok",
      thread: "dur-created-here",
      alias_scope: "local",
      alias_unavailable: "no_registry",
    })
    expect(openSession.mock.calls[0]?.[0]).toMatchObject({ name: "x" })
    expect(await run("thread_create", { thread: "local peer", alias: "y" })).toMatchObject({
      kind: "error",
      error: { code: "device_unavailable" },
    })
  })
})

describe("A5: the relay is paid only", () => {
  test("#given a Free account #when a tool needs another device #then it is relay_requires_paid_plan, nothing is sent or queued, and this device's threads work as before", async () => {
    const a = account({ plan: "plan_required" })
    const { run, openSession, store } = surface(a.remote)
    expect(await run("thread_create", { name: "thread-remote-606", device: "b" })).toMatchObject({
      kind: "error",
      error: { code: "relay_requires_paid_plan" },
    })
    expect(await run("thread_send", { thread: "dur-on-b", message: "x" })).toMatchObject({
      kind: "error",
      error: { code: "relay_requires_paid_plan" },
    })
    expect(await run("thread_list", { all_scope: true })).toMatchObject({
      kind: "ok",
      remote_unavailable: "relay_requires_paid_plan",
    })
    expect(a.sent).toEqual([])
    expect(await store.list()).toEqual([])
    expect(await run("thread_create", { name: "thread-remote-620" })).toMatchObject({
      kind: "ok",
      thread: "dur-created-here",
    })
    expect(openSession).toHaveBeenCalledTimes(1)
  })
})

// #15689: a create on another device that cannot run names why, never a sign-in on a device that is signed in.
describe("a create on another device refused by its cause", () => {
  test.each([
    ["is signed out", { plan: "signed_out" }, "signed_out", { state: "signed_out" }],
    ["needs a sign-in", { plan: "sign_in_required" }, "signed_out", { state: "sign_in_required" }],
    ["cannot answer", { selfDevice: "throws" }, "device_service_unavailable", { state: "unreachable" }],
    ["has remote sessions off", { plan: "disabled" }, "device_unavailable", { state: "disabled" }],
  ] as const)(
    "#given this device's service %s #when thread_create names device b #then it answers %s and nothing reaches b",
    async (_what, options, code, details) => {
      const a = account(options)
      const { run, openSession } = surface(a.remote)
      expect(await run("thread_create", { name: "lane-15689", device: "b" })).toMatchObject({
        kind: "error",
        error: { code, details },
      })
      expect(a.sent).toEqual([])
      expect(openSession).not.toHaveBeenCalled()
    },
  )

  // #15863: a sign_in_required service names why (0.1.31+); each cause gets its own remedy, and only a lapsed or revoked
  // sign-in is sent to log in again. The remedy is the command a caller runs, so the next_action is matched on it.
  test.each([
    ["not_adopted", "omo remote bootstrap"],
    ["device_revoked", "omo login --replace"],
    ["reauth_required", "omo login"],
  ] as const)(
    "#given this device's service needs a sign-in because %s #when thread_create names device b #then it answers that reason and its command %s",
    async (reason, command) => {
      const a = account({ plan: "sign_in_required", signInReason: reason })
      const { run, openSession } = surface(a.remote)
      const result = await run("thread_create", { name: "lane-15863", device: "b" })
      expect(result).toMatchObject({
        kind: "error",
        error: { code: "signed_out", details: { state: "sign_in_required", sign_in_reason: reason } },
      })
      expect(result.kind === "error" ? result.error.next_action : "").toContain(command)
      expect(openSession).not.toHaveBeenCalled()
    },
  )

  test("#given this device's service needs a sign-in and gives no reason #when thread_create names device b #then it names both remedies, adopt and login", async () => {
    const a = account({ plan: "sign_in_required" })
    const { run } = surface(a.remote)
    const result = await run("thread_create", { name: "lane-15863", device: "b" })
    expect(result).toMatchObject({
      kind: "error",
      error: { code: "signed_out", details: { state: "sign_in_required" } },
    })
    const next = result.kind === "error" ? result.error.next_action : ""
    expect(next).toContain("omo remote bootstrap")
    expect(next).toContain("omo login")
  })

  test("#given a caller with no remote surface #when thread_create names device b #then it is device_service_unavailable, never a sign-in", async () => {
    const { run, openSession } = surface(undefined)
    expect(await run("thread_create", { name: "lane-15689", device: "b" })).toMatchObject({
      kind: "error",
      error: { code: "device_service_unavailable", details: { reason: "no_device_service" } },
    })
    expect(openSession).not.toHaveBeenCalled()
  })
})

describe("remote == local: the same call answers the same on b as on this device", () => {
  test.each([
    ["thread_read, a byte budget smaller than the transcript", "thread_read", { max_bytes: 800 }],
    ["thread_read, the whole transcript", "thread_read", {}],
    ["thread_interrupt on an idle thread with a made-up turn id", "thread_interrupt", { turn_id: "bogus" }],
    ["thread_rename to a blank name", "thread_rename", { name: "   " }],
    ["thread_rename to another visible thread's name", "thread_rename", { name: "Other Peer" }],
    ["thread_set_reasoning to a level the model runs", "thread_set_reasoning", { level: "high" }],
    [
      "thread_set_reasoning to a level the model cannot run (the supported list comes from the target's engine)",
      "thread_set_reasoning",
      { level: "xhigh" },
    ],
    ["thread_interrupt on an idle thread", "thread_interrupt", {}],
  ] as const)(
    "#given %s #when it runs on this device and on b #then both answers are the same",
    async (_label, tool, args) => {
      const a = account({
        rows: [B_ROW, { ...B_ROW, session_id: "rk-other", durable_id: "dur-other-on-b", title: "other peer" }],
      })
      const other: ThreadHostSession = {
        sessionId: "route-other",
        durableSessionId: "dur-other",
        cwd: process.cwd(),
        name: "other peer",
        status: "open",
      }
      const local: ThreadHostSession = {
        sessionId: "route-local",
        durableSessionId: "dur-local",
        cwd: process.cwd(),
        name: "local peer",
        status: "open",
      }
      const { run } = surface(a.remote, { sessions: [local, other] })
      const here = await run(tool, { thread: "dur-local", ...args })
      const there = await run(tool, { thread: "dur-on-b", ...args })
      expect(comparable(there)).toEqual(comparable(here))
    },
  )

  // The one close ladder on both legs: the same code for the same engine answer, with the thread named (and its device on b).
  test.each([
    ["a live thread", {}, {}, { kind: "ok", closed: true }],
    [
      "a thread that is no longer live (its session file here; an ended session on b)",
      { rowState: "ended", live: [] },
      { local: false },
      { kind: "ok", closed: false },
    ],
    [
      "a thread with no session file yet that another client still holds",
      { unwritten: true, otherHolders: 1 },
      { closeOutcome: "held_elsewhere" as const },
      { kind: "error", code: "foreign_live_owner" },
    ],
    [
      "a thread held by an interactive terminal",
      { terminal: "current" },
      { terminal: true },
      { kind: "error", code: "unsupported" },
    ],
  ] as const)(
    "#given %s #when thread_close runs on this device and on b #then both answer the same code",
    async (_label, accountOptions, surfaceOptions, expected) => {
      const a = account({ ...accountOptions })
      const here: ThreadHostSession = {
        sessionId: "route-local",
        durableSessionId: "dur-local",
        cwd: process.cwd(),
        name: "local peer",
        status: "open",
        ...("terminal" in surfaceOptions ? { endpoint_kind: "tui" as const } : {}),
      }
      const { run } = surface(a.remote, {
        ...("local" in surfaceOptions ? { sessions: [], diskSessions: ["dur-local"] } : { sessions: [here] }),
        ...("closeOutcome" in surfaceOptions ? { closeOutcome: surfaceOptions.closeOutcome } : {}),
      })
      const shape = (result: ThreadToolResult) =>
        result.kind === "error"
          ? { kind: "error", code: result.error.code }
          : { kind: "ok", closed: (result as { closed?: boolean }).closed }
      const local = await run("thread_close", { thread: "dur-local" })
      const remote = await run("thread_close", { thread: "dur-on-b" })
      expect([shape(local), shape(remote)]).toEqual([expected, expected])
      expect(
        (remote as { device?: string; error?: { details?: { device?: string } } }).device ??
          (remote as { error?: { details?: { device?: string } } }).error?.details?.device,
      ).toBe("b")
    },
  )

  // omo#14478: a terminal thread on b refused the unload as a bare `unsupported` and the caller was told to update omo.
  test.each([
    ["without graceful", {}],
    ["with force", { force: true }],
  ])(
    "#given a thread held by an interactive terminal on b #when thread_close runs %s #then the refusal carries the graceful retry a local terminal close carries",
    async (_name, extra) => {
      const a = account({ terminal: "current" })
      const { run } = surface(a.remote)

      const result = await run("thread_close", { thread: "dur-on-b", ...extra })

      expect(result).toMatchObject({
        kind: "error",
        error: { code: "unsupported", details: { device: "b", retry_with: { graceful: true } } },
      })
      expect((result as { error: { next_action: string } }).error.next_action).not.toContain("Update omo")
      expect(await run("thread_close", { thread: "dur-on-b", graceful: true })).toMatchObject({
        kind: "ok",
        closed: true,
      })
    },
  )

  // omo#14446: a terminal from before graceful close was refused a bare `unsupported`, with no version named.
  test("#given a thread held on b by a terminal from before graceful close #when thread_close runs #then it is refused engine_too_old naming its version and the first that closes it", async () => {
    const a = account({ terminal: "pre_graceful" })
    const { run } = surface(a.remote)

    const result = await run("thread_close", { thread: "dur-on-b" })

    expect(result).toMatchObject({
      kind: "error",
      error: {
        code: "unsupported",
        details: {
          device: "b",
          reason: "engine_too_old",
          engine_version: "2026.11.5-1",
          minimum_engine_version: "2026.11.19-4",
        },
      },
    })
  })

  test("#given a truncated read on both #when each follows its next_cursor #then the second pages match too", async () => {
    const a = account()
    const { run } = surface(a.remote)
    const first = {
      here: await run("thread_read", { thread: "dur-local", max_bytes: 800 }),
      there: await run("thread_read", { thread: "dur-on-b", max_bytes: 800 }),
    }
    expect(first.here).toMatchObject({ kind: "ok", truncated: true })
    const cursor = (result: ThreadToolResult) => (result as { next_cursor?: string }).next_cursor
    const next = {
      here: await run("thread_read", { thread: "dur-local", cursor: cursor(first.here), max_bytes: 800 }),
      there: await run("thread_read", { thread: "dur-on-b", cursor: cursor(first.there), max_bytes: 800 }),
    }
    expect(comparable(next.there)).toEqual(comparable(next.here))
  })

  test("#given a refused rename that also names a new alias #when it runs on either leg #then the alias did not move", async () => {
    const a = account()
    const { run } = surface(a.remote)
    expect(await run("thread_rename", { thread: "dur-local", name: "  ", alias: "kept-free-1" })).toMatchObject({
      kind: "error",
      error: { code: "invalid_arguments" },
    })
    expect(await run("thread_rename", { thread: "dur-on-b", name: "  ", alias: "kept-free-2" })).toMatchObject({
      kind: "error",
      error: { code: "invalid_arguments" },
    })
    expect([...a.aliases.keys()]).toEqual([])
    expect(a.sent.filter((entry) => entry.rpc?.["type"] === "set_session_name")).toEqual([])
  })

  test("#given a name a thread on the target device holds #when thread_create makes it here and on b #then both are name_conflict with one shape and nothing is opened", async () => {
    const a = account()
    const { run, openSession } = surface(a.remote)
    const here = await run("thread_create", { name: "local peer" })
    const there = await run("thread_create", { device: "studio", name: "on b" })
    expect(Object.keys(comparable(there) as object)).toEqual(Object.keys(comparable(here) as object))
    expect(here).toMatchObject({ kind: "error", error: { code: "name_conflict" } })
    expect(there).toMatchObject({ kind: "error", error: { code: "name_conflict" } })
    expect(openSession).not.toHaveBeenCalled()
    expect(a.sent).toEqual([])
  })

  test("#given skills on a create on b #when it opens #then the same initial-skills context a local create sends reaches b", async () => {
    const a = account()
    const { run } = surface(a.remote)
    await run("thread_create", { name: "thread-remote-763", device: "studio", skills: ["programming"] })
    expect(a.sent.find((entry) => entry.rpc?.["type"] === "open_session")?.rpc?.["context"]).toEqual({
      initial_skills: JSON.stringify(["programming"]),
      approvals: "refuse",
    })
  })

  test("#given a fork source on this device #when thread_create forks it naming device b, and forks it by its alias #then the first is invalid_arguments with nothing opened, the second resolves the id here and is refused unsupported", async () => {
    const a = account({ aliases: new Map([["mine", { session_id: "dur-local", device: "here" }]]) })
    const { run, openSession } = surface(a.remote)
    expect(await run("thread_create", { fork_from: "dur-local", device: "studio" })).toMatchObject({
      kind: "error",
      error: { code: "invalid_arguments" },
    })
    expect(a.sent).toEqual([])
    expect(openSession).not.toHaveBeenCalled()
    const forked = await run("thread_create", { fork_from: "mine" })
    expect(openSession).toHaveBeenCalledTimes(0)
    expect((forked as unknown as { error: { details: { thread?: string } } }).error.details.thread).toBe("dur-local")
  })

  test("#given thread_create opens b's thread and names an alias #when it runs #then the alias is held by that thread", async () => {
    const a = account()
    const { run } = surface(a.remote)
    expect(await run("thread_create", { thread: "dur-on-b", alias: "bee" })).toMatchObject({
      kind: "ok",
      thread: "dur-on-b",
      alias: "bee",
    })
    expect(a.aliases.get("bee")).toEqual({ session_id: "dur-on-b", device: "b" })
  })

  test("#given the account list fails after the service said connected #when a tool names a thread on this device by its name #then it answers exactly as with no remote surface", async () => {
    const a = account({ failSessionsList: true })
    const { run } = surface(a.remote)
    const withRemote = await run("thread_read", { thread: "local peer" })
    const without = await surface(undefined).run("thread_read", { thread: "local peer" })
    expect(comparable(withRemote)).toEqual(comparable(without))
    expect(withRemote).toMatchObject({ kind: "ok" })
  })
})

describe("remote == local, round 2: send modes, handoff, list and alias order", () => {
  test.each([
    ["the account session list fails", { failSessionsList: true }],
    ["the alias registry fails", { failAliasesOf: true }],
  ] as const)(
    "#given %s #when thread_list runs with all_scope #then this device's threads are still listed",
    async (_label, options) => {
      const a = account(options)
      const { run } = surface(a.remote)
      const listed = await run("thread_list", { all_scope: true })
      expect(listed).toMatchObject({ kind: "ok" })
      if (listed.kind !== "ok" || !("threads" in listed))
        throw new Error(`thread_list failed: ${JSON.stringify(listed)}`)
      expect(listed.threads.map((thread) => thread.thread)).toContain("dur-local")
    },
  )

  test("#given no remote surface and a thread with no live owner #when thread_rename gives it a blank name #then it is not_resumable, as before the remote tools", async () => {
    const { run } = surface(undefined, { diskSessions: ["dur-disk"] })
    expect(await run("thread_rename", { thread: "dur-disk", name: "   " })).toMatchObject({
      kind: "error",
      error: { code: "not_resumable" },
    })
  })

  test("#given device b is offline #when thread_rename renames b's thread and moves its alias #then it is device_offline, the alias did not move, and nothing is sent", async () => {
    const a = account({ online: false, aliases: new Map([["bee", { session_id: "dur-on-b", device: "b" }]]) })
    const { run } = surface(a.remote)
    expect(await run("thread_rename", { thread: "dur-on-b", name: "renamed", alias: "wasp" })).toMatchObject({
      kind: "error",
      error: { code: "device_offline", details: { device: "b" } },
    })
    expect([...a.aliases.keys()]).toEqual(["bee"])
    expect(a.sent).toEqual([])
  })

  test("#given the alias registry fails while thread_create claims an alias #when the thread was already created on b #then the error names the created thread, so it is not lost", async () => {
    const a = account({ failClaim: true })
    const { run } = surface(a.remote)
    expect(await run("thread_create", { device: "studio", alias: "bee" })).toMatchObject({
      kind: "error",
      error: { code: "device_unavailable", details: { thread: "dur-new-on-b" } },
    })
  })

  test("#given two local threads share a name and an alias spelled the same is held by b's thread #when a tool names it #then the alias wins over the ambiguous local name", async () => {
    const a = account({ aliases: new Map([["twin", { session_id: "dur-on-b", device: "b" }]]) })
    const twins: ThreadHostSession[] = [
      { sessionId: "r1", durableSessionId: "dur-t1", cwd: process.cwd(), name: "twin", status: "open" },
      { sessionId: "r2", durableSessionId: "dur-t2", cwd: process.cwd(), name: "twin", status: "open" },
    ]
    const { run } = surface(a.remote, { sessions: twins })
    expect(await run("thread_read", { thread: "twin" })).toMatchObject({
      kind: "ok",
      thread: "dur-on-b",
      device: "b",
    })
  })
})

describe("K8 / R8.c: a chain carries its count across devices; no count or cost limit by default", () => {
  /**
   * For each hop, the caller runs on a delivery it received at that hop (0: a user-started turn, no cause), as the
   * gateway drain leaves it: an applied row addressed to the caller. Each time, it sends to b. Returns each answer.
   */
  async function sendFromHops(remote: Parameters<typeof surface>[0], hops: readonly number[]) {
    let cause: string | undefined
    const { run, store, agentDir } = surface(remote, { callerCause: () => cause })
    await store.deliveryView("none") // the store worker creates the schema on its first call
    const db = new Database(gatewayDatabasePath(agentDir))
    const answers: ThreadToolResult[] = []
    try {
      for (const [index, hop] of hops.entries()) {
        cause = hop === 0 ? undefined : `received-at-hop-${hop}`
        if (cause !== undefined) {
          db.run(
            "INSERT INTO deliveries (delivery_id, target_durable_id, seq, sender, envelope, body, bytes, mode_requested, state, root_id, hop, created_at, updated_at, expires_at) VALUES (?, 'dur-caller', ?, 'session:dur-peer', '{\"provenance\":{\"workspace\":\"Example\",\"project\":\"project\"}}', 'body', 4, 'auto', 'applied', 'root-chain', ?, 1, 1, 9999999999999)",
            [cause, index + 1, hop],
          )
        }
        answers.push(
          await run("thread_send", {
            thread: "dur-on-b",
            message: `to b from hop ${hop}`,
            idempotency_key: `to-b-${index}`,
          }),
        )
      }
    } finally {
      db.close()
    }
    return answers
  }

  const prompts = (sent: readonly { readonly rpc?: Readonly<Record<string, unknown>> }[]) =>
    sent.filter((entry) => entry.rpc?.["type"] === "admit_external_message").map((entry) => entry.rpc ?? {})

  test("#given a caller at every hop of a chain past 12 #when it sends to b #then b's record carries the caller's hop + 1, nothing is refused and no cost field is sent", async () => {
    const a = account()
    const callerHops = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]
    const answers = await sendFromHops(a.remote, callerHops)
    expect(answers.map((answer) => answer.kind)).toEqual(callerHops.map(() => "ok"))
    const sent = prompts(a.sent)
    expect(sent.map((record) => record["chainCount"])).toEqual(callerHops.map((hop) => hop + 1))
    expect(sent.flatMap((record) => Object.keys(record).filter((key) => /cost/i.test(key)))).toEqual([])
  })

  test("#given b's user set a chain count limit of 3 #when the chain reaches b at hops 1 to 4 #then hops 1-3 start there and hop 4 is refused as data naming chain_count_limit and device b", async () => {
    const a = account({ chainCountLimit: 3 })
    const answers = await sendFromHops(a.remote, [0, 1, 2, 3])
    expect(answers.slice(0, 3).map((answer) => answer.kind)).toEqual(["ok", "ok", "ok"])
    expect(answers[3]).toMatchObject({
      kind: "error",
      error: { details: { device: "b", reason: "chain_count_limit" } },
    })
    expect(prompts(a.sent).map((record) => record["chainCount"])).toEqual([1, 2, 3, 4])
  })
})
