// given / when / then
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { DoriSetIntervalFn } from "../src/daemon/dori-timers.ts"
import {
  appendInbound,
  buildDiscordPresencePayload,
  buildSlackPresencePayload,
  dedupeSlackEvents,
  messengerInboundPath,
  processDiscordMessage,
  processSlackEvent,
  processTelegramUpdate,
  startMessengerLoops,
  type MessengerInboundMessage,
  type MessengerLoopsHandle,
  type MessengerPresencePayload,
} from "../src/daemon/messenger-loops.ts"

const NOW = 1_700_000_000_000
const SENTINEL = "sentinel-telegram-token-abcdef123456"

let rootDir = ""
let doriRoot = ""
const handles: MessengerLoopsHandle[] = []

beforeEach(() => {
  rootDir = mkdtempSync(join(tmpdir(), "messenger-daemon-"))
  doriRoot = join(rootDir, "dori")
})

afterEach(() => {
  for (const handle of handles.splice(0)) handle.stop()
  rmSync(rootDir, { recursive: true, force: true })
})

function startLoops(deps: Parameters<typeof startMessengerLoops>[0]): MessengerLoopsHandle {
  const handle = startMessengerLoops(deps)
  handles.push(handle)
  return handle
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 30; i += 1) await Promise.resolve()
}

interface FakeTimer {
  id: number
  callback: () => void
  ms: number
  cleared: boolean
}

function createFakeScheduler(): {
  timers: FakeTimer[]
  setIntervalFn: DoriSetIntervalFn
  clearIntervalFn: (handle: unknown) => void
} {
  const timers: FakeTimer[] = []
  let nextId = 0
  return {
    timers,
    setIntervalFn: (callback, ms) => {
      nextId += 1
      const timer: FakeTimer = { id: nextId, callback, ms, cleared: false }
      timers.push(timer)
      return timer
    },
    clearIntervalFn: (handle) => {
      if (typeof handle === "object" && handle !== null && "cleared" in handle) {
        handle.cleared = true
      }
    },
  }
}

function jsonResponse(payload: unknown, status = 200): Response {
  return {
    status,
    ok: status >= 200 && status < 300,
    json: async () => payload,
    text: async () => JSON.stringify(payload),
  } as unknown as Response
}

function telegramUpdate(
  updateId: number,
  fromId: number,
  chatId: number,
  text?: string,
  date = 1_700_000_000,
): Record<string, unknown> {
  const message: Record<string, unknown> = {
    message_id: updateId,
    date,
    chat: { id: chatId, type: "private" },
    from: { id: fromId, first_name: "Owner" },
  }
  if (text !== undefined) message["text"] = text
  return { update_id: updateId, message }
}

function readInboundEntries(): MessengerInboundMessage[] {
  const path = messengerInboundPath(doriRoot)
  let text: string
  try {
    text = readFileSync(path, "utf8")
  } catch {
    return []
  }
  return text
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as MessengerInboundMessage)
}

describe("processTelegramUpdate", () => {
  test("#given an owner update in an allowed chat #when processed #then it accepts with the exact message shape", () => {
    // given
    const update = telegramUpdate(101, 42, 42, "hello owner", 1_700_000_000)

    // when
    const result = processTelegramUpdate(update, { ownerIds: ["42"], allowedChatIds: ["42"] })

    // then
    expect(result.accepted).toBe(true)
    expect(result.reason).toBeUndefined()
    expect(result.message).toEqual({
      platform: "telegram",
      id: "telegram:101",
      channel: "42",
      senderId: "42",
      text: "hello owner",
      at: "2023-11-14T22:13:20.000Z",
      updateId: 101,
    })
  })

  test("#given a non-owner sender #when processed #then it rejects owner_not_allowed", () => {
    // given
    const update = telegramUpdate(102, 999, 42, "stranger text")

    // when
    const result = processTelegramUpdate(update, { ownerIds: ["42"] })

    // then
    expect(result.accepted).toBe(false)
    expect(result.reason).toBe("owner_not_allowed")
    expect(result.message).toBeUndefined()
  })

  test("#given a non-numeric owner entry #when processed #then the entry never matches and gates stay strict", () => {
    // given
    const update = telegramUpdate(103, 42, 42, "hi")

    // when
    const onlyJunk = processTelegramUpdate(update, { ownerIds: ["not-a-number"] })
    const withValid = processTelegramUpdate(update, { ownerIds: ["not-a-number", "42"] })

    // then
    expect(onlyJunk.accepted).toBe(false)
    expect(onlyJunk.reason).toBe("owner_not_allowed")
    expect(withValid.accepted).toBe(true)
  })

  test("#given malformed updates #when processed #then each rejects with its malformed reason", () => {
    // given
    const cases: Array<{ update: unknown; reason: string }> = [
      { update: null, reason: "malformed_update" },
      { update: { update_id: "101", message: {} }, reason: "malformed_update_id" },
      { update: { update_id: 101 }, reason: "malformed_message" },
      {
        update: { update_id: 101, message: { chat: { id: "42" }, from: { id: 42 } } },
        reason: "malformed_chat_id",
      },
      {
        update: { update_id: 101, message: { chat: { id: 42 } } },
        reason: "malformed_sender_id",
      },
      {
        update: { update_id: 101, message: { chat: { id: 42 }, from: { id: "42" } } },
        reason: "malformed_sender_id",
      },
    ]

    // when / then
    for (const { update, reason } of cases) {
      const result = processTelegramUpdate(update, {})
      expect(result.accepted).toBe(false)
      expect(result.reason).toBe(reason)
    }
  })

  test("#given an update without text #when processed #then it accepts with empty text", () => {
    // given
    const update = telegramUpdate(104, 42, 42)

    // when
    const result = processTelegramUpdate(update, { ownerIds: ["42"] })

    // then
    expect(result.accepted).toBe(true)
    expect(result.message?.text).toBe("")
  })

  test("#given a chat outside the allowlist #when processed #then it rejects chat_not_allowed", () => {
    // given
    const update = telegramUpdate(105, 42, -100123, "group text")

    // when
    const rejected = processTelegramUpdate(update, { ownerIds: ["42"], allowedChatIds: ["42"] })
    const allowed = processTelegramUpdate(update, { ownerIds: ["42"], allowedChatIds: ["-100123"] })
    const ungated = processTelegramUpdate(update, { ownerIds: ["42"], allowedChatIds: [] })

    // then
    expect(rejected.accepted).toBe(false)
    expect(rejected.reason).toBe("chat_not_allowed")
    expect(allowed.accepted).toBe(true)
    expect(allowed.message?.channel).toBe("-100123")
    expect(ungated.accepted).toBe(true)
  })
})

describe("dedupeSlackEvents", () => {
  test("#given duplicate event_id values #when deduped #then the first wins and order is preserved", () => {
    // given
    const events = [
      { event_id: "Ev1", channel: "C1", ts: "1700000000.1", text: "first" },
      { event_id: "Ev2", channel: "C1", ts: "1700000001.1", text: "second" },
      { event_id: "Ev1", channel: "C1", ts: "1700000000.1", text: "duplicate" },
    ]

    // when
    const result = dedupeSlackEvents(events)

    // then
    expect(result.map((event) => event.text)).toEqual(["first", "second"])
  })

  test("#given same ts and channel but different event_ids #when deduped #then both are kept", () => {
    // given
    const events = [
      { event_id: "EvA", channel: "C1", ts: "1700000000.1", text: "a" },
      { event_id: "EvB", channel: "C1", ts: "1700000000.1", text: "b" },
    ]

    // when
    const result = dedupeSlackEvents(events)

    // then
    expect(result.map((event) => event.text)).toEqual(["a", "b"])
  })

  test("#given no event_id values #when deduped #then ts plus channel is the key", () => {
    // given
    const events = [
      { channel: "C1", ts: "1700000000.1", text: "first" },
      { channel: "C1", ts: "1700000000.1", text: "duplicate" },
      { channel: "C2", ts: "1700000000.1", text: "other channel" },
      { text: "no key one" },
      { text: "no key two" },
    ]

    // when
    const result = dedupeSlackEvents(events)

    // then
    expect(result.map((event) => event.text)).toEqual(["first", "other channel", "no key one", "no key two"])
  })
})

describe("presence payload builders", () => {
  test("#given each defined status #when slack payloads build #then online is active and the rest are away", () => {
    // given / when / then
    expect(buildSlackPresencePayload("online")).toEqual({ presence: "active" })
    expect(buildSlackPresencePayload("idle")).toEqual({ presence: "away" })
    expect(buildSlackPresencePayload("dnd")).toEqual({ presence: "away" })
    expect(buildSlackPresencePayload("invisible")).toEqual({ presence: "away" })
  })

  test("#given each defined status #when discord payloads build #then the status passes through", () => {
    // given / when / then
    expect(buildDiscordPresencePayload("online")).toEqual({ status: "online" })
    expect(buildDiscordPresencePayload("idle")).toEqual({ status: "idle" })
    expect(buildDiscordPresencePayload("dnd")).toEqual({ status: "dnd" })
    expect(buildDiscordPresencePayload("invisible")).toEqual({ status: "invisible" })
  })

  test("#given an undefined status #when a builder runs #then it throws invalid_presence_status", () => {
    // given / when / then
    expect(() => buildSlackPresencePayload("busy")).toThrow("invalid presence status")
    expect(() => buildDiscordPresencePayload("")).toThrow("invalid presence status")
    try {
      buildDiscordPresencePayload("away")
      throw new Error("builder should have thrown")
    } catch (err) {
      const code = (err as { code?: unknown }).code
      expect(code).toBe("invalid_presence_status")
    }
  })
})

describe("processSlackEvent", () => {
  test("#given a message event #when processed #then it accepts with an ISO time from ts", () => {
    // given
    const event = {
      type: "message",
      event_id: "Ev9",
      channel: "C123",
      user: "Uowner",
      text: "slack hello",
      ts: "1700000000.000000",
    }

    // when
    const result = processSlackEvent(event, { ownerIds: ["Uowner"], allowedChatIds: ["C123"] })

    // then
    expect(result.accepted).toBe(true)
    expect(result.message).toEqual({
      platform: "slack",
      id: "slack:Ev9",
      channel: "C123",
      senderId: "Uowner",
      text: "slack hello",
      at: "2023-11-14T22:13:20.000Z",
      ts: "1700000000.000000",
      eventId: "Ev9",
    })
  })

  test("#given a reaction event #when processed #then it refuses unsupported_event", () => {
    // given
    const event = { type: "reaction_added", event_id: "EvR", channel: "C123", user: "U1", ts: "1700000000.1" }

    // when
    const result = processSlackEvent(event, {})

    // then
    expect(result.accepted).toBe(false)
    expect(result.reason).toBe("unsupported_event")
  })

  test("#given malformed message events and a non-owner #when processed #then reasons are pinned", () => {
    // given
    const cases: Array<{ event: unknown; ctx: Parameters<typeof processSlackEvent>[1]; reason: string }> = [
      { event: { type: "message", user: "U1", ts: "1700000000.1" }, ctx: {}, reason: "malformed_channel" },
      { event: { type: "message", channel: "C1", ts: "1700000000.1" }, ctx: {}, reason: "malformed_sender_id" },
      { event: { type: "message", channel: "C1", user: "U1", ts: "never" }, ctx: {}, reason: "malformed_ts" },
      {
        event: { type: "message", channel: "C1", user: "U2", ts: "1700000000.1", text: "x" },
        ctx: { ownerIds: ["U1"] },
        reason: "owner_not_allowed",
      },
      {
        event: { type: "message", subtype: "message_changed", channel: "C1", user: "U1", ts: "1700000000.1" },
        ctx: {},
        reason: "unsupported_event",
      },
    ]

    // when / then
    for (const { event, ctx, reason } of cases) {
      const result = processSlackEvent(event, ctx)
      expect(result.accepted).toBe(false)
      expect(result.reason).toBe(reason)
    }
  })
})

describe("processDiscordMessage", () => {
  test("#given a gateway message #when processed #then it accepts with normalized fields", () => {
    // given
    const message = {
      id: "120000000000000001",
      channel_id: "110000000000000001",
      author: { id: "420000000000000001", username: "owner" },
      content: "discord hello",
      timestamp: "2023-11-14T22:13:20.000Z",
    }

    // when
    const result = processDiscordMessage(message, { ownerIds: ["420000000000000001"] })

    // then
    expect(result.accepted).toBe(true)
    expect(result.message).toEqual({
      platform: "discord",
      id: "discord:120000000000000001",
      channel: "110000000000000001",
      senderId: "420000000000000001",
      text: "discord hello",
      at: "2023-11-14T22:13:20.000Z",
      messageId: "120000000000000001",
    })
  })

  test("#given bot-authored and malformed messages #when processed #then reasons are pinned", () => {
    // given
    const cases: Array<{ message: unknown; reason: string }> = [
      {
        message: { id: "1", channel_id: "2", author: { id: "3", bot: true }, content: "beep" },
        reason: "bot_author",
      },
      { message: { channel_id: "2", author: { id: "3" } }, reason: "malformed_message_id" },
      { message: { id: "1", author: { id: "3" } }, reason: "malformed_channel" },
      { message: { id: "1", channel_id: "2", author: {} }, reason: "malformed_sender_id" },
      { message: "nope", reason: "malformed_message" },
    ]

    // when / then
    for (const { message, reason } of cases) {
      const result = processDiscordMessage(message, {})
      expect(result.accepted).toBe(false)
      expect(result.reason).toBe(reason)
    }
  })
})

describe("appendInbound", () => {
  test("#given the same inbound id twice #when appended #then the first close wins", () => {
    // given
    const entry: MessengerInboundMessage = {
      platform: "telegram",
      id: "telegram:55",
      channel: "42",
      senderId: "42",
      text: "stored once",
      at: "2023-11-14T22:13:20.000Z",
      updateId: 55,
    }

    // when
    const first = appendInbound(doriRoot, entry)
    const second = appendInbound(doriRoot, { ...entry, text: "duplicate write" })

    // then
    expect(first.appended).toBe(true)
    expect(second.appended).toBe(false)
    expect(second.existing?.platform).toBe("telegram")
    const entries = readInboundEntries()
    expect(entries).toHaveLength(1)
    expect(entries[0]?.text).toBe("stored once")
  })
})

describe("startMessengerLoops telegram poll", () => {
  test("#given owner and stranger updates #when tickNow runs #then one inbound lands, the offset persists, and the token stays in the URL only", async () => {
    // given
    const urls: string[] = []
    let call = 0
    const fakeFetch = async (input: Parameters<typeof fetch>[0]): Promise<Response> => {
      urls.push(String(input))
      call += 1
      if (call === 1) {
        return jsonResponse({
          ok: true,
          result: [telegramUpdate(101, 42, 42, "owner message"), telegramUpdate(102, 999, 42, "stranger message")],
        })
      }
      return jsonResponse({ ok: true, result: [] })
    }
    const scheduler = createFakeScheduler()
    const handle = startLoops({
      doriRoot,
      tokenRefs: { telegram: "env:TELEGRAM_BOT_TOKEN" },
      enabled: { telegram: true },
      env: { TELEGRAM_BOT_TOKEN: SENTINEL },
      fetchFn: fakeFetch as unknown as typeof fetch,
      config: { platforms: { telegram: { ownerIds: ["42"] } } },
      scheduler,
      now: () => NOW,
    })

    // when
    const first = await handle.tickNow("telegram")

    // then
    expect(first.platforms["telegram"]).toMatchObject({ ran: true, accepted: 1, rejected: 1, appended: 1 })
    const entries = readInboundEntries()
    expect(entries).toHaveLength(1)
    expect(entries[0]?.text).toBe("owner message")
    expect(entries[0]?.id).toBe("telegram:101")
    expect(JSON.stringify(entries)).not.toContain(SENTINEL)
    expect(urls).toHaveLength(1)
    expect(urls[0]).toContain(`bot${SENTINEL}/getUpdates?offset=0&timeout=0`)
    const offsetRaw: unknown = JSON.parse(readFileSync(join(doriRoot, "messenger", "telegram-offset.json"), "utf8"))
    expect(offsetRaw).toEqual({ offset: 103 })
    const status = handle.status()
    expect(status.platforms["telegram"]).toMatchObject({ enabled: true, mode: "poll", lastOffset: 103, lastPollAt: NOW })
    expect(status.inboundCount).toBe(1)
    expect(JSON.stringify(status)).not.toContain(SENTINEL)
    expect(JSON.stringify(first)).not.toContain(SENTINEL)

    // when (second tick reuses the persisted offset)
    const second = await handle.tickNow("telegram")

    // then
    expect(second.platforms["telegram"]).toMatchObject({ ran: true, accepted: 0, appended: 0 })
    expect(urls).toHaveLength(2)
    expect(urls[1]).toContain("offset=103")
    expect(readInboundEntries()).toHaveLength(1)
  })

  test("#given a fetch that throws with the token in its message #when tickNow runs #then the scrubbed error is recorded and the offset is unchanged", async () => {
    // given
    const reported: string[] = []
    const fakeFetch = async (): Promise<Response> => {
      throw new Error(`fetch failed for https://api.telegram.org/bot${SENTINEL}/getUpdates?offset=0`)
    }
    const handle = startLoops({
      doriRoot,
      tokenRefs: { telegram: "env:TELEGRAM_BOT_TOKEN" },
      enabled: { telegram: true },
      env: { TELEGRAM_BOT_TOKEN: SENTINEL },
      fetchFn: fakeFetch as unknown as typeof fetch,
      scheduler: createFakeScheduler(),
      now: () => NOW,
      onError: (error, info) => {
        reported.push(error.message)
        reported.push(info.message)
      },
    })

    // when
    const result = await handle.tickNow("telegram")

    // then
    expect(result.platforms["telegram"]?.ran).toBe(true)
    expect(result.platforms["telegram"]?.error).toContain("[redacted]")
    expect(JSON.stringify(result)).not.toContain(SENTINEL)
    const status = handle.status()
    expect(status.platforms["telegram"]?.lastOffset).toBe(0)
    expect(status.platforms["telegram"]?.lastError).toContain("[redacted]")
    expect(JSON.stringify(status)).not.toContain(SENTINEL)
    expect(JSON.stringify(reported)).not.toContain(SENTINEL)
    expect(readInboundEntries()).toHaveLength(0)
  })

  test("#given a missing env token #when tickNow runs #then the loader code is recorded and the fetch never fires", async () => {
    // given
    let fetchCalls = 0
    const fakeFetch = async (): Promise<Response> => {
      fetchCalls += 1
      return jsonResponse({ ok: true, result: [] })
    }
    const handle = startLoops({
      doriRoot,
      tokenRefs: { telegram: "env:MISSING_TELEGRAM_TOKEN" },
      enabled: { telegram: true },
      env: {},
      fetchFn: fakeFetch as unknown as typeof fetch,
      scheduler: createFakeScheduler(),
      now: () => NOW,
    })

    // when
    const result = await handle.tickNow("telegram")

    // then
    expect(result.platforms["telegram"]?.ran).toBe(true)
    expect(result.platforms["telegram"]?.error).toContain("token_env_not_found")
    expect(handle.status().platforms["telegram"]?.lastError).toContain("token_env_not_found")
    expect(fetchCalls).toBe(0)
  })

  test("#given no enabled flag or no token ref #when tickNow runs #then nothing polls and status says not_configured", async () => {
    // given
    let fetchCalls = 0
    const fakeFetch = async (): Promise<Response> => {
      fetchCalls += 1
      return jsonResponse({ ok: true, result: [] })
    }
    const handle = startLoops({
      doriRoot,
      tokenRefs: { telegram: "env:TELEGRAM_BOT_TOKEN" },
      env: { TELEGRAM_BOT_TOKEN: SENTINEL },
      fetchFn: fakeFetch as unknown as typeof fetch,
      scheduler: createFakeScheduler(),
      now: () => NOW,
    })
    const noRef = startLoops({
      doriRoot,
      enabled: { telegram: true },
      env: { TELEGRAM_BOT_TOKEN: SENTINEL },
      fetchFn: fakeFetch as unknown as typeof fetch,
      scheduler: createFakeScheduler(),
      now: () => NOW,
    })

    // when
    const result = await handle.tickNow()

    // then
    expect(fetchCalls).toBe(0)
    expect(result.platforms["telegram"]).toMatchObject({ ran: false, mode: "not_configured" })
    expect(handle.status().platforms["telegram"]).toMatchObject({
      enabled: false,
      mode: "not_configured",
      configured: true,
      lastOffset: 0,
    })
    expect(noRef.status().platforms["telegram"]).toMatchObject({ enabled: false, mode: "not_configured", configured: false })
    expect(JSON.stringify(handle.status())).not.toContain(SENTINEL)
  })
})

describe("startMessengerLoops watch and presence", () => {
  test("#given a slack watch runner returning duplicate lines across ticks #when tickNow runs #then inbound dedupes to unique events", async () => {
    // given
    const eventOne = {
      type: "message",
      event_id: "Ev100",
      channel: "C123",
      user: "Uowner",
      text: "watch one",
      ts: "1700000000.000001",
    }
    const eventTwo = {
      type: "message",
      event_id: "Ev101",
      channel: "C123",
      user: "Uowner",
      text: "watch two",
      ts: "1700000001.000001",
    }
    const lines = [JSON.stringify(eventOne), JSON.stringify(eventOne), JSON.stringify(eventTwo)].join("\n")
    const handle = startLoops({
      doriRoot,
      tokenRefs: { slack: "env:SLACK_TOKEN" },
      enabled: { slack: true },
      env: { SLACK_TOKEN: "slack-dummy" },
      config: { platforms: { slack: { ownerIds: ["Uowner"] } } },
      watchRunners: { slack: async () => ({ stdout: lines }) },
      scheduler: createFakeScheduler(),
      now: () => NOW,
    })

    // when
    const first = await handle.tickNow("slack")
    const second = await handle.tickNow("slack")

    // then
    expect(first.platforms["slack"]).toMatchObject({ ran: true, accepted: 2, appended: 2 })
    expect(second.platforms["slack"]).toMatchObject({ ran: true, accepted: 2, appended: 0 })
    const entries = readInboundEntries()
    expect(entries.map((entry) => entry.id)).toEqual(["slack:Ev100", "slack:Ev101"])
    expect(handle.status().platforms["slack"]).toMatchObject({ enabled: true, mode: "watch" })
    expect(handle.status().inboundCount).toBe(2)
  })

  test("#given discord enabled without a watch runner #when status is read #then it honestly reports external_watch", async () => {
    // given
    const handle = startLoops({
      doriRoot,
      tokenRefs: { discord: "env:DISCORD_TOKEN" },
      enabled: { discord: true },
      env: { DISCORD_TOKEN: "discord-dummy" },
      scheduler: createFakeScheduler(),
      now: () => NOW,
    })

    // when
    const result = await handle.tickNow("discord")

    // then
    expect(result.platforms["discord"]).toMatchObject({ ran: false, mode: "external_watch" })
    expect(handle.status().platforms["discord"]).toMatchObject({
      enabled: false,
      mode: "external_watch",
      configured: true,
      presence: "not_configured",
    })
    expect(readInboundEntries()).toHaveLength(0)
  })

  test("#given slack and discord presence ports #when started and ticked #then each port receives its platform payload", async () => {
    // given
    const slackPayloads: MessengerPresencePayload[] = []
    const discordPayloads: MessengerPresencePayload[] = []
    const handle = startLoops({
      doriRoot,
      presencePorts: {
        slack: {
          setPresence: (payload) => {
            slackPayloads.push(payload)
          },
        },
        discord: {
          setPresence: async (payload) => {
            discordPayloads.push(payload)
          },
        },
      },
      presenceStatus: "idle",
      scheduler: createFakeScheduler(),
      now: () => NOW,
    })

    // when (start fires presence once per port)
    await flushMicrotasks()

    // then
    expect(slackPayloads).toEqual([{ presence: "away" }])
    expect(discordPayloads).toEqual([{ status: "idle" }])
    expect(handle.status().platforms["slack"]?.presence).toBe("active")
    expect(handle.status().platforms["discord"]?.presence).toBe("active")
    expect(handle.status().platforms["telegram"]?.presence).toBe("unsupported")

    // when (explicit tick sends again)
    await handle.tickNow("slack")
    await handle.tickNow("discord")

    // then
    expect(slackPayloads).toEqual([{ presence: "away" }, { presence: "away" }])
    expect(discordPayloads).toEqual([{ status: "idle" }, { status: "idle" }])
  })

  test("#given a fake scheduler #when the interval fires and stop runs #then polling happens once and handles clear", async () => {
    // given
    let fetchCalls = 0
    const fakeFetch = async (): Promise<Response> => {
      fetchCalls += 1
      return jsonResponse({ ok: true, result: [] })
    }
    const scheduler = createFakeScheduler()
    const handle = startLoops({
      doriRoot,
      tokenRefs: { telegram: "env:TELEGRAM_BOT_TOKEN" },
      enabled: { telegram: true },
      env: { TELEGRAM_BOT_TOKEN: SENTINEL },
      fetchFn: fakeFetch as unknown as typeof fetch,
      scheduler,
      now: () => NOW,
    })

    // when
    expect(scheduler.timers).toHaveLength(1)
    expect(scheduler.timers[0]?.ms).toBe(30_000)
    scheduler.timers[0]?.callback()
    await flushMicrotasks()

    // then
    expect(fetchCalls).toBe(1)
    expect(handle.status().running).toBe(true)

    // when (stop clears; late ticks and timer fires are inert)
    handle.stop()
    handle.stop()
    const afterStop = await handle.tickNow("telegram")

    // then
    expect(scheduler.timers[0]?.cleared).toBe(true)
    expect(afterStop.platforms).toEqual({})
    expect(handle.status().running).toBe(false)
    expect(fetchCalls).toBe(1)
  })
})
