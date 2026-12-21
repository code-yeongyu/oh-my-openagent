import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createGatewayStore, type GatewayStore } from "../gateway/store"
import type { OutboundDelivery } from "../gateway/transport"
import { B_ROW, createRemoteThreadFixture, ENGINE } from "../thread-remote-fixture"
import type { RemoteSessionRow } from "../remote/ports"
import { createRelayTransport } from "./relay-transport"
import { provenanceOf } from "../refusal-texts"
import { commandWaitMs, withCallDeadline } from "../../call-budget/call-deadline"

const { account, cleanup } = createRemoteThreadFixture()
const directories: string[] = []
const stores: GatewayStore[] = []
afterEach(async () => {
  await cleanup()
  await Promise.all(stores.splice(0).map((store) => store.dispose()))
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

type Sent = { readonly rpc?: Readonly<Record<string, unknown>> }
const admits = (sent: readonly Sent[]) =>
  sent.filter((entry) => entry.rpc?.["type"] === "admit_external_message").map((entry) => entry.rpc ?? {})

function transport(
  remote: Parameters<typeof createRelayTransport>[0]["remote"],
  extra: Partial<Parameters<typeof createRelayTransport>[0]> = {},
) {
  const agentDir = mkdtempSync(join(tmpdir(), "relay-transport-"))
  directories.push(agentDir)
  const store = createGatewayStore({ agentDir })
  stores.push(store)
  const log: string[] = []
  // Every background wait resolves at once unless the test holds it: the schedule, not the clock, is under test.
  const waits: Array<{ readonly ms: number; readonly release: () => void }> = []
  const released = { value: true }
  const retryDelay = (ms: number, signal: AbortSignal) =>
    new Promise<void>((resolve) => {
      if (released.value || signal.aborted) return resolve()
      waits.push({ ms, release: resolve })
      signal.addEventListener("abort", () => resolve(), { once: true })
    })
  const relay = createRelayTransport({
    remote,
    store,
    senderProvenance: async () => ({ workspace: "w", project: "p" }),
    log: (line) => log.push(line),
    heldRetryDelaysMs: [5, 15, 30],
    retryDelay,
    ...extra,
  })
  return { relay, log, waits, released }
}

const delivery = (text: string, key: string): OutboundDelivery => ({
  sender: { kind: "session", durable_id: "dur-caller", name: "planner" },
  caller_id: "dur-caller",
  target: { kind: "remote", row: B_ROW },
  text,
  mode: "auto",
  idempotency_key: key,
  args: { thread: B_ROW.session_id, message: text },
})

/** Waits for `count` admit records on the fixture, failing with the records seen so far instead of hanging. */
async function admitted(sent: readonly Sent[], count: number): Promise<void> {
  const deadline = Date.now() + 5_000
  while (admits(sent).length < count) {
    if (Date.now() > deadline) throw new Error(`waited 5 s for ${count} admit records, saw ${admits(sent).length}`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

// #15011: the receiving engine admits one delivery per delivery id (admit_external_message answers already_admitted for
// an id its history holds). A keyed delivery's id is derived from the sender and the key, so a repeat from another
// process, whose gateway store holds no receipt, reaches the holder under the id it already admitted.
// Held (held-answers.ts send-derived-id-remote): dev's random delivery id until slice T1b derives it on both legs.
describe("a keyed delivery to another device is named as dev names it while its id is held", () => {
  test("#given a keyed delivery #when a second process with an empty store sends it again #then the two admit records carry two delivery ids, as dev answers", async () => {
    const a = account()
    await transport(a.remote).relay.deliver(delivery("once", "k-same"))
    await transport(a.remote).relay.deliver(delivery("once", "k-same"))
    const ids = admits(a.sent).map((record) => record["deliveryId"])
    expect({ admits: ids.length, ids: new Set(ids).size }).toEqual({ admits: 2, ids: 2 })
  })

  test("#given two unkeyed-looking deliveries under different keys #when each is sent #then their delivery ids differ", async () => {
    const a = account()
    await transport(a.remote).relay.deliver(delivery("one", "k-1"))
    await transport(a.remote).relay.deliver(delivery("two", "k-2"))
    const ids = admits(a.sent).map((record) => record["deliveryId"])
    expect(new Set(ids).size).toBe(2)
  })
})

describe("a delivery the receiver's open draft holds is queued at once, like a same-device one, and re-sent in the background", () => {
  // omo#14130 review H1: the call's budget bounds the call, never the background re-sends it queued.
  test("#given a held delivery sent inside a call whose budget is already spent #when it is re-sent in the background #then the re-send carries no inherited deadline and still goes out", async () => {
    const a = account({ heldDraft: 1, engine: { ...ENGINE, pending: 1 } })
    const admitWaits: number[] = []
    const remote = {
      ...a.remote,
      sessions: {
        ...a.remote.sessions,
        sessionCommand: (...args: Parameters<typeof a.remote.sessions.sessionCommand>) => {
          if (args[2]["type"] === "admit_external_message") admitWaits.push(commandWaitMs(45_000))
          return a.remote.sessions.sessionCommand(...args)
        },
      },
    }
    const { relay } = transport(remote)
    const sent = await withCallDeadline(Date.now() - 1, () => relay.deliver(delivery("held past budget", "k-h1")))
    expect(sent).toMatchObject({ kind: "ok", delivery: { kind: "follow_up" } })
    await admitted(a.sent, 2)
    expect(admitWaits.slice(1)).toEqual([45_000])
  })

  test("#given idle b's user has a draft open that holds two admissions #when a message is sent #then the send answers a follow-up queued at b's pending count at once, the record reaches b three times as a follow-up after the first start, and the third is taken", async () => {
    const a = account({ heldDraft: 2, engine: { ...ENGINE, pending: 2 } })
    const { relay, log } = transport(a.remote)
    const first = await relay.deliver(delivery("hold me", "k1"))
    expect(first).toMatchObject({
      kind: "ok",
      device: "b",
      delivery: { kind: "follow_up", queue_position: 2 },
      deduplicated: false,
      effective_mode: "follow_up",
    })
    await admitted(a.sent, 3)
    const records = admits(a.sent)
    expect(new Set(records.map((record) => record["deliveryId"])).size).toBe(1)
    // The probe found b idle, so the first record starts a turn; the draft held it, so the re-sends wait behind it.
    expect(records.map((record) => /effective=(\S+)/.exec(String(record["text"]))?.[1])).toEqual([
      "start",
      "follow_up",
      "follow_up",
    ])
    expect(records[2]?.["text"]).toBe(records[1]?.["text"])
    expect(log.filter((line) => line.startsWith("relay_delivery_held:"))).toHaveLength(2)
    expect(log.filter((line) => line.startsWith("relay_delivery_failed:"))).toEqual([])
    // The receiver took the third; nothing more is sent and a retry of the send under its key replays the first answer.
    expect(await relay.deliver(delivery("hold me", "k1"))).toMatchObject({
      kind: "ok",
      deduplicated: true,
      delivery: { kind: "follow_up", queue_position: 2 },
    })
    expect(admits(a.sent)).toHaveLength(3)
  })

  test("#given b is mid-turn and its user's draft holds the default-mode steer #when the draft goes after the turn ended #then the re-send is a follow-up under the same delivery id and the message is taken, never a turn_conflict the sender does not see", async () => {
    // b answers the probe mid-turn on turn 3 and holds the first admit behind its draft; by the re-send its turn is over.
    let reads = 0
    const engine = {
      ...ENGINE,
      pending: 1,
      currentTurnId: "3",
      get streaming() {
        return reads++ < 2
      },
    }
    const a = account({ heldDraft: 1, engine })
    const { relay, log } = transport(a.remote)
    const first = await relay.deliver(delivery("steer me", "k6"))
    expect(first).toMatchObject({
      kind: "ok",
      device: "b",
      delivery: { kind: "follow_up", queue_position: 1 },
      effective_mode: "follow_up",
    })
    await admitted(a.sent, 2)
    const records = admits(a.sent)
    expect(records.map((record) => [record["deliverAs"], record["expectedTurnId"] ?? null])).toEqual([
      ["steer", "3"],
      ["followUp", null],
    ])
    expect(new Set(records.map((record) => record["deliveryId"])).size).toBe(1)
    expect(String(records[1]?.["text"])).toContain(" requested=auto effective=follow_up ")
    expect(log.filter((line) => line.startsWith("relay_delivery_failed:"))).toEqual([])
  })

  test("#given a draft that outlasts every re-send #when the schedule is exhausted #then the send already answered queued, the re-sends stop, and one failure line names the delivery", async () => {
    const a = account({ heldDraft: 10, engine: { ...ENGINE, pending: 1 } })
    const { relay, log } = transport(a.remote)
    expect(await relay.deliver(delivery("still held", "k2"))).toMatchObject({
      kind: "ok",
      delivery: { kind: "follow_up", queue_position: 1 },
    })
    await admitted(a.sent, 4)
    expect(admits(a.sent)).toHaveLength(4)
    expect(log.filter((line) => line.startsWith("relay_delivery_failed:"))).toHaveLength(1)
    expect(log.at(-1)).toContain(String(admits(a.sent)[0]?.["deliveryId"]))
  })

  test("#given a held delivery whose re-send is waiting #when the transport is disposed #then no further record is sent", async () => {
    const a = account({ heldDraft: 10, engine: { ...ENGINE, pending: 1 } })
    const { relay, waits, released } = transport(a.remote)
    released.value = false
    expect(await relay.deliver(delivery("abandoned", "k3"))).toMatchObject({
      kind: "ok",
      delivery: { kind: "follow_up" },
    })
    await admitted(a.sent, 1)
    const deadline = Date.now() + 5_000
    while (waits.length === 0) {
      if (Date.now() > deadline) throw new Error("waited 5 s for the first background wait to be armed")
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    relay.dispose()
    // The armed wait is released after the dispose: a dispose that did nothing would let the re-send go out here.
    for (const wait of waits.splice(0)) wait.release()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(admits(a.sent)).toHaveLength(1)
  })

  test.each([
    ["held_draft", { heldDraft: 1 }, false],
    [
      "already_admitted",
      {
        admitOutcome: {
          kind: "ok" as const,
          response: {
            type: "response",
            command: "admit_external_message",
            success: true,
            data: { kind: "already_admitted", turnId: "9" },
          },
        },
      },
      true,
    ],
  ])(
    "#given an IDLE receiver (pendingMessageCount 0) that answers %s #when a message is sent #then the send is queued at position 1 (the delivery is first in line there), never idempotency_uncertain",
    async (_kind, options, deduplicated) => {
      const a = account({ ...options, engine: { ...ENGINE, pending: 0 } })
      const { relay, released } = transport(a.remote)
      released.value = false
      expect(await relay.deliver(delivery("to an idle b", "k5"))).toMatchObject({
        kind: "ok",
        device: "b",
        deduplicated,
        delivery: { kind: "follow_up", queue_position: 1 },
      })
      expect(admits(a.sent)).toHaveLength(1)
      relay.dispose()
    },
  )

  // #12927: an explicit steer the draft holds is answered queued; when its turn is over by the re-send, the sender can read the refusal.
  const steer = (key: string): OutboundDelivery => ({
    ...delivery("steer me", key),
    mode: "steer",
    expected_turn_id: "3",
  })

  test("#given b streams turn 3 and its user's draft holds one admission #when a steer of turn 3 is sent and turn 3 ends before the re-send #then the send answered queued, and a retry under the same key replays turn_conflict naming the delivery", async () => {
    const engine = { ...ENGINE, streaming: true, currentTurnId: "3", pending: 0 }
    const a = account({ heldDraft: 1, engine })
    // Subscribed before the send: the re-send's failure line is written after the receipt is revised.
    const log: string[] = []
    let failed: () => void = () => undefined
    const failure = new Promise<void>((resolve) => {
      failed = resolve
    })
    // Turn 3 ends while the draft holds the steer: the wait before the re-send is where it ends.
    const { relay } = transport(a.remote, {
      retryDelay: async () => {
        engine.streaming = false
      },
      log: (line) => {
        log.push(line)
        if (line.startsWith("relay_delivery_failed:")) failed()
      },
    })
    expect(await relay.deliver(steer("s1"))).toMatchObject({
      kind: "ok",
      device: "b",
      delivery: { kind: "follow_up", queue_position: 1 },
      effective_mode: "steer",
    })
    let breaker: ReturnType<typeof setTimeout> | undefined
    await Promise.race([
      failure,
      new Promise<never>((_, reject) => {
        breaker = setTimeout(
          () => reject(new Error(`waited 5 s for the re-send's failure line; log: ${log.join(" | ")}`)),
          5_000,
        )
      }),
    ]).finally(() => clearTimeout(breaker))
    expect(admits(a.sent)).toHaveLength(2)
    const deliveryId = String(admits(a.sent)[0]?.["deliveryId"])
    expect(await relay.deliver(steer("s1"))).toMatchObject({
      kind: "error",
      error: { code: "turn_conflict", details: { device: "b", delivery_id: deliveryId } },
    })
    expect(admits(a.sent)).toHaveLength(2)
    expect(log.filter((line) => line.startsWith("relay_receipt_unrevised:"))).toEqual([])
  })

  test("#given a held steer whose turn still runs at the re-send #when b takes it #then a retry under the same key still replays the queued answer", async () => {
    const a = account({ heldDraft: 1, engine: { ...ENGINE, streaming: true, currentTurnId: "3", pending: 0 } })
    const { relay, log } = transport(a.remote)
    expect(await relay.deliver(steer("s2"))).toMatchObject({
      kind: "ok",
      delivery: { kind: "follow_up" },
      effective_mode: "steer",
    })
    await admitted(a.sent, 2)
    expect(await relay.deliver(steer("s2"))).toMatchObject({
      kind: "ok",
      deduplicated: true,
      delivery: { kind: "follow_up", queue_position: 1 },
    })
    expect(log.filter((line) => line.startsWith("relay_delivery_failed:"))).toEqual([])
  })

  test("#12886: #given b is parked on a tool PERMISSION prompt (get_state has an open dialog, streaming, pendingMessageCount 0) #when a default-mode message is sent #then it is queued behind the approval with waiting_on, not steered into the parked turn", async () => {
    const a = account({
      engine: {
        ...ENGINE,
        streaming: true,
        pending: 0,
        currentTurnId: "7",
        pendingDialogs: [{ id: "perm-1", kind: "permission" }],
      },
    })
    const { relay } = transport(a.remote)
    expect(await relay.deliver(delivery("while b waits on a permission", "k7"))).toMatchObject({
      kind: "ok",
      device: "b",
      effective_mode: "follow_up",
      delivery: { kind: "follow_up", queue_position: 1, waiting_on: { kind: "approval", device: "b" } },
    })
    expect(admits(a.sent)).toHaveLength(1)
    relay.dispose()
  })

  test("#12886: #given b is parked on an approval (get_state has an open question, pendingMessageCount 0) #when a message is sent #then the send is queued with waiting_on approval on b, not idempotency_uncertain", async () => {
    const a = account({
      engine: {
        ...ENGINE,
        streaming: true,
        pending: 0,
        currentTurnId: "7",
        pendingQuestions: [{ id: "q-1", kind: "permission" }],
      },
    })
    const { relay } = transport(a.remote)
    expect(await relay.deliver(delivery("while b waits on a human", "k6"))).toMatchObject({
      kind: "ok",
      device: "b",
      delivery: { kind: "follow_up", queue_position: 1, waiting_on: { kind: "approval", device: "b" } },
    })
    expect(admits(a.sent)).toHaveLength(1)
    relay.dispose()
  })

  test("#given b is mid-turn and its get_state counts no admitted delivery (senpi enqueues one straight to the agent's follow-up queue, outside pendingMessageCount) #when a follow_up message is sent #then the engine's queued admission is the answer: queued with its delivery id, never idempotency_uncertain", async () => {
    const a = account({ engine: { ...ENGINE, streaming: true, currentTurnId: "0", pending: 0 } })
    const { relay } = transport(a.remote)
    const sent = await relay.deliver({ ...delivery("then reply SECOND_OK", "k8"), mode: "follow_up" })
    const deliveryId = admits(a.sent)[0]?.["deliveryId"]
    expect(typeof deliveryId).toBe("string")
    expect(sent).toMatchObject({
      kind: "ok",
      device: "b",
      delivery_id: deliveryId,
      effective_mode: "follow_up",
      delivery: { kind: "follow_up", queue_position: 1 },
    })
    expect(admits(a.sent)).toHaveLength(1)
    relay.dispose()
  })

  test("#given b answers the admission queued and the get_state read after it fails #when the message is sent #then the queued admission is still the answer at position 1, never idempotency_uncertain", async () => {
    const a = account({
      engine: { ...ENGINE, streaming: true, currentTurnId: "0", pending: 0 },
      stateRefusedAfterAdmit: "reply_lost",
    })
    const { relay } = transport(a.remote)
    const sent = await relay.deliver({ ...delivery("after a lost state read", "k9"), mode: "follow_up" })
    expect(sent).toMatchObject({ kind: "ok", device: "b", delivery: { kind: "follow_up", queue_position: 1 } })
    expect(admits(a.sent)).toHaveLength(1)
    relay.dispose()
  })

  test("#given b already holds the delivery (a lost reply retried) #when the retry reaches b #then the send is deduplicated at b's real pending count, not an invented 1", async () => {
    const a = account({
      admitOutcome: {
        kind: "ok",
        response: {
          type: "response",
          command: "admit_external_message",
          success: true,
          data: { kind: "already_admitted", turnId: "9" },
        },
      },
      engine: { ...ENGINE, streaming: true, pending: 3 },
    })
    const { relay } = transport(a.remote)
    expect(await relay.deliver(delivery("again", "k4"))).toMatchObject({
      kind: "ok",
      device: "b",
      deduplicated: true,
      delivery: { kind: "follow_up", queue_position: 3 },
    })
  })
})

// #14320: b's engine can answer a steer whose turn is no longer the running one as reply data (`data.kind`) or as a refused
// command (`reason`). Both forms are the same race and the sender answers them alike, never as an unsupported device.
describe("a steer admission the receiver answers turn_conflict or not_steerable, in either form (#14320)", () => {
  type Outcome = Awaited<ReturnType<Parameters<typeof createRelayTransport>[0]["remote"]["sessions"]["sessionCommand"]>>
  const replyConflict: Outcome = {
    kind: "ok",
    response: {
      type: "response",
      command: "admit_external_message",
      success: true,
      data: { kind: "turn_conflict", turnId: "4" },
    },
  }
  const forms: ReadonlyArray<readonly [string, Outcome]> = [
    ["reply data turn_conflict", replyConflict],
    ["refused turn_conflict", { kind: "refused", reason: "turn_conflict" }],
    ["refused not_steerable", { kind: "refused", reason: "not_steerable" }],
  ]

  /** b streams turn 3; its steer admissions answer `answer` (the first `times` of them), every other record reaches the fixture. */
  function racing(answer: Outcome, times = Number.POSITIVE_INFINITY) {
    const a = account({ engine: { ...ENGINE, streaming: true, currentTurnId: "3", pending: 0 } })
    const records: Array<Readonly<Record<string, unknown>>> = []
    let answered = 0
    const remote = {
      ...a.remote,
      sessions: {
        ...a.remote.sessions,
        sessionCommand: (...args: Parameters<typeof a.remote.sessions.sessionCommand>) => {
          const rpc = args[2]
          if (rpc["type"] !== "admit_external_message") return a.remote.sessions.sessionCommand(...args)
          records.push(rpc)
          if (rpc["deliverAs"] === "steer" && answered < times) {
            answered += 1
            return Promise.resolve(answer)
          }
          if (rpc["deliverAs"] !== "steer" && times === Number.POSITIVE_INFINITY) return Promise.resolve(answer)
          return a.remote.sessions.sessionCommand(...args)
        },
      },
    }
    return { remote, records }
  }

  test.each(forms)(
    "#given b streams turn 3 and its steer admission answers %s #when a default-mode message is sent #then it is re-sent once on the follow-up lane under the same delivery id and answered queued with effective_mode follow_up",
    async (_form, answer) => {
      const { remote, records } = racing(answer, 1)
      const { relay } = transport(remote)
      const sent = await relay.deliver(delivery("race the turn", "r1"))
      expect(sent).toMatchObject({
        kind: "ok",
        device: "b",
        effective_mode: "follow_up",
        delivery: { kind: "follow_up", queue_position: 1 },
      })
      expect(records.map((record) => [record["deliverAs"], record["expectedTurnId"] ?? null])).toEqual([
        ["steer", "3"],
        ["followUp", null],
      ])
      expect(new Set(records.map((record) => record["deliveryId"])).size).toBe(1)
      relay.dispose()
    },
  )

  test("#given b refuses the steer turn_conflict and then the follow-up re-send turn_conflict too #when a default-mode message is sent #then that refusal is the answer with its own code, after exactly two records", async () => {
    const { remote, records } = racing({ kind: "refused", reason: "turn_conflict" })
    const { relay } = transport(remote)
    expect(await relay.deliver(delivery("race twice", "r2"))).toMatchObject({
      kind: "error",
      error: { code: "turn_conflict", details: { device: "b" } },
    })
    expect(records.map((record) => record["deliverAs"])).toEqual(["steer", "followUp"])
    relay.dispose()
  })

  test.each([
    [forms[0]?.[0], "turn_conflict", forms[0]?.[1]],
    [forms[1]?.[0], "turn_conflict", forms[1]?.[1]],
    [forms[2]?.[0], "not_steerable", forms[2]?.[1]],
  ] as const)(
    "#given b streams turn 3 and its steer admission answers %s #when an explicit steer of turn 3 is sent #then it answers %s naming the device, with no re-send",
    async (_form, code, answer) => {
      const { remote, records } = racing(answer as Outcome)
      const { relay } = transport(remote)
      expect(
        await relay.deliver({ ...delivery("steer turn 3", "r3"), mode: "steer", expected_turn_id: "3" }),
      ).toMatchObject({ kind: "error", error: { code, details: { device: "b" } } })
      expect(records.map((record) => record["deliverAs"])).toEqual(["steer"])
      relay.dispose()
    },
  )
})

describe("a held explicit steer whose background re-send is refused turn_conflict (#14320 review)", () => {
  test("#given b's draft holds a steer of turn 3 and refuses its re-send turn_conflict #when the re-send settles #then a retry under the same key replays turn_conflict naming the delivery, and nothing more is sent", async () => {
    const a = account({ heldDraft: 1, engine: { ...ENGINE, streaming: true, currentTurnId: "3", pending: 0 } })
    const records: Array<Readonly<Record<string, unknown>>> = []
    const remote = {
      ...a.remote,
      sessions: {
        ...a.remote.sessions,
        sessionCommand: (...args: Parameters<typeof a.remote.sessions.sessionCommand>) => {
          if (args[2]["type"] === "admit_external_message") {
            records.push(args[2])
            if (records.length > 1) return Promise.resolve({ kind: "refused" as const, reason: "turn_conflict" })
          }
          return a.remote.sessions.sessionCommand(...args)
        },
      },
    }
    // Subscribed before the send: the re-send's failure line is written once it settled.
    const log: string[] = []
    let failed: () => void = () => undefined
    const failure = new Promise<void>((resolve) => {
      failed = resolve
    })
    const { relay } = transport(remote, {
      log: (line) => {
        log.push(line)
        if (line.startsWith("relay_delivery_failed:")) failed()
      },
    })
    const steer: OutboundDelivery = { ...delivery("steer me", "s9"), mode: "steer", expected_turn_id: "3" }
    expect(await relay.deliver(steer)).toMatchObject({
      kind: "ok",
      delivery: { kind: "follow_up", queue_position: 1 },
      effective_mode: "steer",
    })
    let breaker: ReturnType<typeof setTimeout> | undefined
    await Promise.race([
      failure,
      new Promise<never>((_, reject) => {
        breaker = setTimeout(
          () => reject(new Error(`waited 5 s for the re-send's failure line; log: ${log.join(" | ")}`)),
          5_000,
        )
      }),
    ]).finally(() => clearTimeout(breaker))
    expect(records.map((record) => record["deliverAs"])).toEqual(["steer", "steer"])
    expect(new Set(records.map((record) => record["deliveryId"])).size).toBe(1)
    const deliveryId = String(records[0]?.["deliveryId"])
    expect(await relay.deliver(steer)).toMatchObject({
      kind: "error",
      error: { code: "turn_conflict", details: { device: "b", delivery_id: deliveryId } },
    })
    expect(records).toHaveLength(2)
    expect(log.filter((line) => line.startsWith("relay_receipt_unrevised:"))).toEqual([])
  })
})

describe("a person's waiting send names its prompt so its follow can anchor on the stored entry (#13272 review)", () => {
  const personSend = (key: string, clientMessageId?: string): OutboundDelivery => ({
    sender: { kind: "person", uid: 1, user: "u" },
    caller_id: "person:1",
    target: { kind: "remote", row: B_ROW },
    text: "/review the diff",
    mode: "follow_up",
    idempotency_key: key,
    ...(clientMessageId === undefined ? {} : { client_message_id: clientMessageId }),
    args: { target: "b", text: "/review the diff" },
  })
  const prompts = (sent: readonly Sent[]) =>
    sent.filter((entry) => entry.rpc?.["type"] === "prompt").map((entry) => entry.rpc ?? {})

  test("#given a delivery that carries a client message id #when it is sent #then the prompt record carries it as clientMessageId", async () => {
    const a = account()
    const { relay } = transport(a.remote)
    expect(await relay.deliver(personSend("p1", "cm-1"))).toMatchObject({ kind: "ok" })
    expect(prompts(a.sent).map((record) => record["clientMessageId"])).toEqual(["cm-1"])
  })

  test("#given a delivery without one #when it is sent #then the prompt record has no clientMessageId key at all", async () => {
    const a = account()
    const { relay } = transport(a.remote)
    expect(await relay.deliver(personSend("p2"))).toMatchObject({ kind: "ok" })
    expect(prompts(a.sent).map((record) => "clientMessageId" in record)).toEqual([false])
  })
})

describe("a receiver whose engine holds the delivery answers the hold, never an uncertain admission", () => {
  // senpi#7014: an idle held receiver answers admit_external_message with `held` and its hold kinds; the engine keeps the
  // delivery as a held notice. The sender must read that typed wait, not idempotency_uncertain (a re-send would duplicate).
  test("#given b's engine answers held (a person's Stop) #when a message is sent #then the send is queued waiting on that hold on b", async () => {
    const a = account({
      engine: { ...ENGINE, pending: 0 },
      admitOutcome: {
        kind: "ok" as const,
        response: {
          type: "response",
          command: "admit_external_message",
          success: true,
          data: { kind: "held", holds: ["session_hold"], turnId: "4" },
        },
      },
    })
    const { relay } = transport(a.remote)
    expect(await relay.deliver(delivery("to a held b", "k-held"))).toMatchObject({
      kind: "ok",
      device: "b",
      delivery: { kind: "follow_up", queue_position: 1, waiting_on: { kind: "hold", device: "b" } },
    })
    expect(admits(a.sent)).toHaveLength(1)
    relay.dispose()
  })

  // #15271: a re-send under the same id (a lost reply, a second sender process) is answered already_admitted; the hold
  // b's get_state reports still holds the message, so the deduplicated answer names it like the first one did.
  test("#given b's session is held by an interrupted run and already admitted the delivery #when the retry reaches b #then the deduplicated send still waits on that hold on b", async () => {
    const a = account({
      engine: { ...ENGINE, pending: 0 },
      liveState: { paused: true, holds: [{ kind: "session_hold", key: "interrupted-run" }] },
      admitOutcome: {
        kind: "ok" as const,
        response: {
          type: "response",
          command: "admit_external_message",
          success: true,
          data: { kind: "already_admitted", turnId: "4" },
        },
      },
    })
    const { relay } = transport(a.remote)
    expect(await relay.deliver(delivery("to a held b, again", "k-held-again"))).toMatchObject({
      kind: "ok",
      device: "b",
      deduplicated: true,
      delivery: { kind: "follow_up", queue_position: 1, waiting_on: { kind: "hold", device: "b" } },
    })
    relay.dispose()
  })

  test("#given b's engine answers held behind its engine-turn cap (senpi#7138) #when a message is sent #then the send is queued waiting on that cap on b, by name, never started", async () => {
    const a = account({
      engine: { ...ENGINE, pending: 0 },
      admitOutcome: {
        kind: "ok" as const,
        response: {
          type: "response",
          command: "admit_external_message",
          success: true,
          data: { kind: "held", turnId: "8", engineTurnCap: { reason: "cap-per-resume-window", count: 8 } },
        },
      },
    })
    const { relay } = transport(a.remote)
    expect(await relay.deliver(delivery("to a capped b", "k-cap"))).toMatchObject({
      kind: "ok",
      device: "b",
      delivery: {
        kind: "follow_up",
        queue_position: 1,
        waiting_on: { kind: "engine_turn_cap", reason: "cap-per-resume-window", count: 8, device: "b" },
      },
    })
    expect(admits(a.sent)).toHaveLength(1)
    relay.dispose()
  })
})

describe("a listing row whose device left the roster is refused, never resolved onto another device", () => {
  // #14305 follow-up: the send paths hold the row's exact device id, and that id alone decides: without exact-id
  // resolution the id falls through to name and prefix matching, so a different device that shares its prefix or
  // carries its text as a name passes the online check for a device the row never named.
  const rowOf = (device: string): RemoteSessionRow => ({
    device,
    session_id: "rk-stale",
    durable_id: "dur-stale",
    title: "stale row",
    project: "/work/stale",
    path: "/work/stale",
    state: "idle",
    updated_ms: 1_700_000_000_000,
  })
  const staleDelivery = (row: RemoteSessionRow, key: string): OutboundDelivery => ({
    ...delivery("stale row send", key),
    target: { kind: "remote", row },
  })

  test.each([
    ["another device's id starts with the row's device id", "b7c41e09", "b7c41e09d2a64f1e", "other lab"],
    ["another device's name is the row's device id", "b7c41e09d2a64f1e", "c1a50e0000000001", "b7c41e09d2a64f1e"],
  ])(
    "#given %s #when the row's thread is delivered to #then not_found as for an unknown device and nothing is sent",
    async (_case, gone, otherId, otherName) => {
      const a = account({
        rows: [rowOf(gone)],
        removed: [gone],
        devices: [{ device: otherId, label: otherName, online: true }],
      })
      const { relay } = transport(a.remote)
      const sent = await relay.deliver(staleDelivery(rowOf(gone), "k-stale"))
      expect(sent).toMatchObject({
        kind: "error",
        error: { code: "not_found", details: { kind: "device", device: gone } },
      })
      // The refusal carries the account's devices as candidates, exactly as an unknown device does.
      const candidates =
        sent.kind === "error" ? ((sent.error.details?.["candidates"] ?? []) as readonly { device: string }[]) : []
      expect(candidates.map((candidate) => candidate.device)).toEqual(["here", "b", otherId])
      expect(a.sent).toEqual([])
    },
  )
})

// #14358: b refuses the admission engine_capability_missing and names attach_required (the port already re-attached and
// sent it once more): the send answers device_unavailable naming the cause, never "update omo and senpi".
/** A relay whose b refuses every admission with `refusal`; every other record reaches the fixture. */
function refusingAdmission(refusal: { readonly kind: "refused"; readonly reason: string; readonly detail?: string }) {
  const a = account({ engine: { ...ENGINE, pending: 0 } })
  const remote = {
    ...a.remote,
    sessions: {
      ...a.remote.sessions,
      sessionCommand: (...args: Parameters<typeof a.remote.sessions.sessionCommand>) =>
        args[2]["type"] === "admit_external_message"
          ? Promise.resolve(refusal)
          : a.remote.sessions.sessionCommand(...args),
    },
  }
  return transport(remote).relay
}
describe("an admission refused engine_capability_missing that names its cause", () => {
  const refusing = (detail: string | undefined) =>
    refusingAdmission({
      kind: "refused",
      reason: "engine_capability_missing",
      ...(detail === undefined ? {} : { detail }),
    })

  test("#given b refuses the admission naming attach_required #when a message is sent #then it answers device_unavailable naming the cause", async () => {
    const relay = refusing("attach_required")
    expect(await relay.deliver(delivery("to a session b serves from a terminal", "cm-attach"))).toMatchObject({
      kind: "error",
      error: {
        code: "device_unavailable",
        details: { device: "b", reason: "engine_capability_missing", cause: "attach_required" },
      },
    })
    relay.dispose()
  })

  test("#given b refuses the admission naming no cause #when a message is sent #then it stays unsupported", async () => {
    const relay = refusing(undefined)
    expect(await relay.deliver(delivery("to an old engine", "cm-old"))).toMatchObject({
      kind: "error",
      error: { code: "unsupported" },
    })
    relay.dispose()
  })
})

// #15887: b's engine refuses the admission for a reason that names no older build. A session with no model credential
// there is answered with the sign-in remedy on that device, any other reason as b's own refusal; neither carries the
// update remedy, which only a version or capability gap does.
describe("an admission b's engine refuses for a reason that is not a version gap (#15887)", () => {
  test.each([
    ["provider_credentials_missing", "prompt_not_started", "relay.engine_no_credentials", "provider_sign_in"],
    ["provider_credentials_expired", "prompt_not_started", "relay.engine_no_credentials", "provider_sign_in"],
    ["admission_paused", "unsupported", "relay.engine_refused", undefined],
  ] as const)(
    "#given b refuses the admission %s #when a message is sent #then it answers %s from %s with remedy %s",
    async (reason, code, template, remedy) => {
      const relay = refusingAdmission({ kind: "refused", reason })
      const sent = await relay.deliver(delivery("to a session b refuses", `nv-${reason}`))
      expect(sent).toMatchObject({ kind: "error", error: { code, details: { device: "b", reason } } })
      const error = sent.kind === "error" ? sent.error : undefined
      expect(error?.details?.["remedy"]).toBe(remedy)
      expect(error === undefined ? undefined : provenanceOf(error)?.id).toBe(template)
      relay.dispose()
    },
  )
})

// #14051, senpi#7592: the engine's receipt now names the delivery's own one-based position among the receiver's pending
// peer deliveries (held first, in admission order, then queued; `null` once a replayed id is no longer pending). The
// sender's get_state probe counts the receiver's user messages, not peer admissions, so a position read from it is
// wrong both ways: high behind the user's own follow-ups, low behind another peer's earlier admission. The receipt is
// the receiver's word; a null position or an engine without the field leaves it unknown, where the probe's pending
// count is the best the sender has (1 where the probe counts none: the receipt proves the delivery is held there).
describe("a receipt that names the delivery's own position answers it, not the probe's pending count (#14051)", () => {
  const admission = (
    data: Record<string, unknown>,
    engine: { pending?: number; streaming?: boolean; currentTurnId?: string },
  ) =>
    account({
      engine: { ...ENGINE, ...engine },
      admitOutcome: {
        kind: "ok" as const,
        response: {
          type: "response",
          command: "admit_external_message",
          success: true,
          data,
        },
      },
    })

  test("#given b's receipt names the delivery second in line behind b's own one pending user message #when a follow-up message is sent #then the send answers the receipt's position 2, not the probe's 1", async () => {
    const a = admission(
      { kind: "queued", turnId: "4", queuePosition: 2 },
      { streaming: true, currentTurnId: "4", pending: 1 },
    )
    const { relay } = transport(a.remote)
    expect(await relay.deliver({ ...delivery("second in line", "qp-behind-user"), mode: "follow_up" })).toMatchObject({
      kind: "ok",
      device: "b",
      delivery: { kind: "follow_up", queue_position: 2 },
    })
    expect(admits(a.sent)).toHaveLength(1)
    relay.dispose()
  })

  test("#given b's receipt names the delivery second in line behind another peer's admission (b's get_state counts no user messages) #when a follow-up message is sent #then the send answers the receipt's position 2, not the probe's 1", async () => {
    const a = admission(
      { kind: "queued", turnId: "4", queuePosition: 2 },
      { streaming: true, currentTurnId: "4", pending: 0 },
    )
    const { relay } = transport(a.remote)
    expect(await relay.deliver({ ...delivery("second in line", "qp-behind-peer"), mode: "follow_up" })).toMatchObject({
      kind: "ok",
      device: "b",
      delivery: { kind: "follow_up", queue_position: 2 },
    })
    expect(admits(a.sent)).toHaveLength(1)
    relay.dispose()
  })

  test("#given b's receipt answers held behind its session hold at the delivery's own position 2 #when a message is sent #then the send is queued at position 2 waiting on that hold, not the probe's 1", async () => {
    const a = admission({ kind: "held", holds: ["session_hold"], turnId: "4", queuePosition: 2 }, { pending: 0 })
    const { relay } = transport(a.remote)
    expect(await relay.deliver(delivery("to a held b, in line", "qp-held"))).toMatchObject({
      kind: "ok",
      device: "b",
      delivery: { kind: "follow_up", queue_position: 2, waiting_on: { kind: "hold", device: "b" } },
    })
    relay.dispose()
  })

  test("#given b's open draft holds the delivery, its receipt at position 2 #when the send settles #then it answers a follow-up at position 2, not the probe's 1, and is re-sent under the same delivery id", async () => {
    const a = admission({ kind: "held_draft", turnId: "4", queuePosition: 2 }, { pending: 0 })
    const { relay, released } = transport(a.remote)
    released.value = false
    expect(await relay.deliver(delivery("draft holds two", "qp-draft"))).toMatchObject({
      kind: "ok",
      device: "b",
      effective_mode: "follow_up",
      delivery: { kind: "follow_up", queue_position: 2 },
    })
    expect(admits(a.sent)).toHaveLength(1)
    relay.dispose()
  })

  test("#given b's receipt answers held behind its engine-turn cap at the delivery's own position 2 #when a message is sent #then the send is queued at position 2 naming the cap, not the probe's 1", async () => {
    const a = admission(
      { kind: "held", turnId: "8", engineTurnCap: { reason: "cap-per-resume-window", count: 8 }, queuePosition: 2 },
      { pending: 0 },
    )
    const { relay } = transport(a.remote)
    expect(await relay.deliver(delivery("to a capped b, in line", "qp-cap"))).toMatchObject({
      kind: "ok",
      device: "b",
      delivery: {
        kind: "follow_up",
        queue_position: 2,
        waiting_on: { kind: "engine_turn_cap", reason: "cap-per-resume-window", count: 8, device: "b" },
      },
    })
    relay.dispose()
  })

  test("#given b's receipt answers already_admitted for a replayed id with a null position (the delivery is no longer pending) #when the retry settles #then the send falls back to the probe's position 1, never an invented 2", async () => {
    const a = admission({ kind: "already_admitted", turnId: "4", queuePosition: null }, { pending: 0 })
    const { relay } = transport(a.remote)
    expect(await relay.deliver(delivery("the delivered one, again", "qp-null"))).toMatchObject({
      kind: "ok",
      device: "b",
      deduplicated: true,
      delivery: { kind: "follow_up", queue_position: 1 },
    })
    relay.dispose()
  })

  test("#given an older b whose receipt names no position #when a queued admission settles behind b's one pending user message #then the send still answers the probe's position, as before", async () => {
    const a = admission({ kind: "queued", turnId: "4" }, { streaming: true, currentTurnId: "4", pending: 1 })
    const { relay } = transport(a.remote)
    expect(await relay.deliver({ ...delivery("no position yet", "qp-absent"), mode: "follow_up" })).toMatchObject({
      kind: "ok",
      device: "b",
      delivery: { kind: "follow_up", queue_position: 1 },
    })
    relay.dispose()
  })
})
