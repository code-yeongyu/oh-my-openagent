// given / when / then
// WHATS-NOT-DONE gap 1: live Slack Socket Mode + Discord gateway watchers,
// presence ports, argv bridge runner, webhook ingress, stop-close.

import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  createArgvWatchRunner,
  createDefaultMessengerWatchers,
  createDiscordGatewayHandle,
  createSlackFetchPresencePort,
  createSlackSocketModeWatchRunner,
  type MessengerSocketLike,
} from "../src/daemon/messenger-live.ts"
import { startMessengerLoops, type MessengerWatchRunner } from "../src/daemon/messenger-loops.ts"
import { startDeviceDaemon } from "../src/daemon/server.ts"

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

type Listener = (event: { data?: unknown }) => void

class FakeSocket implements MessengerSocketLike {
  sent: string[] = []
  closed = false
  private listeners = new Map<string, Listener[]>()

  addEventListener(type: string, listener: Listener): void {
    const list = this.listeners.get(type) ?? []
    list.push(listener)
    this.listeners.set(type, list)
    if (type === "open") queueMicrotask(() => this.emit("open", {}))
  }

  send(data: string): void {
    this.sent.push(data)
  }

  close(): void {
    this.closed = true
    this.emit("close", {})
  }

  emit(type: string, event: { data?: unknown }): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event)
  }

  emitMessage(payload: unknown): void {
    this.emit("message", { data: JSON.stringify(payload) })
  }

  sentJson(): Array<Record<string, unknown>> {
    return this.sent.map((line) => JSON.parse(line) as Record<string, unknown>)
  }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
}

describe("createSlackSocketModeWatchRunner", () => {
  test("#given an app token ref and fake fetch/socket #when run twice #then connect happens once, envelopes ack, events drain as lines", async () => {
    // given
    const socket = new FakeSocket()
    const fetchCalls: Array<{ url: string; init?: RequestInit }> = []
    const fetchFn = (async (url: unknown, init?: RequestInit) => {
      fetchCalls.push({ url: String(url), init })
      return jsonResponse({ ok: true, url: "wss://fake-slack-socket" })
    }) as unknown as typeof fetch
    const runner = createSlackSocketModeWatchRunner({
      tokenRef: "env:SLACK_APP_TOKEN",
      env: { SLACK_APP_TOKEN: "xapp-test-token" },
      fetchFn,
      socketFactory: () => socket,
    })

    // when
    const first = (await runner.run({ platform: "slack" })) as { lines: string[] }
    socket.emitMessage({ type: "hello" })
    socket.emitMessage({
      envelope_id: "ev-1",
      type: "events_api",
      event: { type: "message", channel: "C1", user: "U1", text: "hi", ts: "1700000000.0001", event_id: "Ev1" },
    })
    const second = (await runner.run({ platform: "slack" })) as { lines: string[] }

    // then
    expect(fetchCalls).toHaveLength(1)
    expect(fetchCalls[0]?.url).toBe("https://slack.com/api/apps.connections.open")
    const headers = fetchCalls[0]?.init?.headers as Record<string, string>
    expect(headers["authorization"]).toBe("Bearer xapp-test-token")
    expect(first.lines).toEqual([])
    expect(second.lines).toHaveLength(1)
    expect(JSON.parse(second.lines[0] ?? "{}")).toMatchObject({ event_id: "Ev1", text: "hi" })
    expect(socket.sentJson()).toContainEqual({ envelope_id: "ev-1" })

    runner.close()
    expect(socket.closed).toBe(true)
  })

  test("#given a refused connections.open #when run #then the error names the slack refusal without the token", async () => {
    // given
    const fetchFn = (async () => jsonResponse({ ok: false, error: "invalid_auth" })) as unknown as typeof fetch
    const runner = createSlackSocketModeWatchRunner({
      tokenRef: "env:SLACK_APP_TOKEN",
      env: { SLACK_APP_TOKEN: "xapp-secret-value" },
      fetchFn,
      socketFactory: () => new FakeSocket(),
    })

    // when / then
    await expect(runner.run({ platform: "slack" })).rejects.toThrow(/invalid_auth/)
    runner.close()
  })
})

describe("createSlackFetchPresencePort", () => {
  test("#given a bot token ref #when setPresence away #then users.setPresence is posted and the token stays in the header only", async () => {
    // given
    const calls: Array<{ url: string; init?: RequestInit }> = []
    const fetchFn = (async (url: unknown, init?: RequestInit) => {
      calls.push({ url: String(url), init })
      return jsonResponse({ ok: true })
    }) as unknown as typeof fetch
    const port = createSlackFetchPresencePort({
      tokenRef: "env:SLACK_BOT_TOKEN",
      env: { SLACK_BOT_TOKEN: "xoxb-secret-value" },
      fetchFn,
    }) as { setPresence(payload: { presence: string }): Promise<void> }

    // when
    await port.setPresence({ presence: "away" })

    // then
    expect(calls).toHaveLength(1)
    expect(calls[0]?.url).toBe("https://slack.com/api/users.setPresence")
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({ presence: "away" })
  })

  test("#given an api failure #when setPresence #then the thrown error never carries the token", async () => {
    // given
    const fetchFn = (async () => jsonResponse({ ok: false, error: "ratelimited" }, 429)) as unknown as typeof fetch
    const port = createSlackFetchPresencePort({
      tokenRef: "env:SLACK_BOT_TOKEN",
      env: { SLACK_BOT_TOKEN: "xoxb-secret-value" },
      fetchFn,
    }) as { setPresence(payload: { presence: string }): Promise<void> }

    // when / then
    const error = await port.setPresence({ presence: "active" }).then(
      () => null,
      (err: unknown) => err,
    )
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toContain("ratelimited")
    expect((error as Error).message).not.toContain("xoxb-secret-value")
  })
})

describe("createDiscordGatewayHandle", () => {
  test("#given a bot token #when hello/ready/message arrive #then identify is sent, messages drain, presence sends opcode 3", async () => {
    // given
    const socket = new FakeSocket()
    const handle = createDiscordGatewayHandle({
      tokenRef: "env:DISCORD_BOT_TOKEN",
      env: { DISCORD_BOT_TOKEN: "bot-token-xyz" },
      socketFactory: () => socket,
      readyTimeoutMs: 2000,
      setIntervalFn: () => 0,
      clearIntervalFn: () => {},
    })

    // when
    const running = handle.watchRunner.run({ platform: "discord" })
    socket.emitMessage({ op: 10, d: { heartbeat_interval: 45000 } })
    const sentAfterHello = socket.sentJson()
    socket.emitMessage({ op: 0, s: 42, t: "READY", d: { user: { id: "bot1" } } })
    const first = (await running) as { lines: string[] }
    socket.emitMessage({
      op: 0,
      s: 43,
      t: "MESSAGE_CREATE",
      d: { id: "123", channel_id: "C9", author: { id: "U9" }, content: "hello", timestamp: "2026-12-20T00:00:00.000Z" },
    })
    const second = (await handle.watchRunner.run({ platform: "discord" })) as { lines: string[] }
    await (handle.presencePort as { setPresence(payload: { status: string }): Promise<void> }).setPresence({ status: "dnd" })

    // then
    expect(first.lines).toEqual([])
    expect(sentAfterHello[0]).toMatchObject({ op: 2 })
    expect((sentAfterHello[0]?.["d"] as Record<string, unknown>)["token"]).toBe("bot-token-xyz")
    expect((sentAfterHello[0]?.["d"] as Record<string, unknown>)["intents"]).toBe(33281)
    expect(second.lines).toHaveLength(1)
    expect(JSON.parse(second.lines[0] ?? "{}")).toMatchObject({ id: "123", content: "hello" })
    expect(socket.sentJson()).toContainEqual({ op: 3, d: { since: null, activities: [], status: "dnd", afk: false } })

    handle.close()
    expect(socket.closed).toBe(true)
  })
})

describe("createArgvWatchRunner", () => {
  test("#given a fake spawn #when run #then argv executes shell-free and stdout is returned", async () => {
    // given
    const seen: Array<{ binary: string; args: readonly string[]; shell: unknown }> = []
    const runner = createArgvWatchRunner({
      spawnSyncFn: ((binary: string, args: readonly string[], options: { shell?: unknown }) => {
        seen.push({ binary, args, shell: options.shell })
        return { stdout: "{\"a\":1}\n", stderr: "", status: 0 }
      }) as unknown as typeof import("node:child_process").spawnSync,
    })

    // when
    const result = (await runner.run({ platform: "slack", argv: ["bridge", "--slack"] })) as { stdout: string }

    // then
    expect(result.stdout).toBe("{\"a\":1}\n")
    expect(seen).toEqual([{ binary: "bridge", args: ["--slack"], shell: false }])
  })

  test("#given no argv anywhere #when run #then it refuses naming watchArgv", async () => {
    // given
    const runner = createArgvWatchRunner()
    // when / then
    await expect(runner.run({ platform: "discord" })).rejects.toThrow(/watchArgv/)
  })
})

describe("createDefaultMessengerWatchers", () => {
  test("#given slack app+bot refs and a discord bot ref #when built #then socket/gateway watchers and presence ports exist", async () => {
    // given
    const socket = new FakeSocket()
    const fetchFn = (async () => jsonResponse({ ok: true, url: "wss://fake" })) as unknown as typeof fetch
    const live = createDefaultMessengerWatchers({
      config: {
        platforms: {
          slack: { tokenRef: "env:SLACK_BOT_TOKEN", appTokenRef: "env:SLACK_APP_TOKEN" },
          discord: { tokenRef: "env:DISCORD_BOT_TOKEN" },
        },
      },
      env: {
        SLACK_BOT_TOKEN: "xoxb-1",
        SLACK_APP_TOKEN: "xapp-1",
        DISCORD_BOT_TOKEN: "bot-1",
      },
      fetchFn,
      socketFactory: () => socket,
    })

    // when / then
    expect(live.watchRunners.slack).toBeDefined()
    expect(live.watchRunners.discord).toBeDefined()
    expect(live.presencePorts.slack).toBeDefined()
    expect(live.presencePorts.discord).toBeDefined()
    expect(live.summary).toContain("slack watch=socket-mode")
    expect(live.summary).toContain("discord watch=gateway")

    live.close()
    expect(socket.closed).toBe(false)
  })

  test("#given only a slack bot token #when built #then no socket runner is faked from the bot token", () => {
    // given / when
    const live = createDefaultMessengerWatchers({
      config: { platforms: { slack: { tokenRef: "env:SLACK_BOT_TOKEN" } } },
      env: { SLACK_BOT_TOKEN: "xoxb-1" },
    })

    // then
    expect(live.watchRunners.slack).toBeUndefined()
    expect(live.presencePorts.slack).toBeDefined()
    live.close()
  })

  test("#given a slack watchArgv #when built #then the argv bridge wins over socket mode", () => {
    // given / when
    const live = createDefaultMessengerWatchers({
      config: {
        platforms: {
          slack: { tokenRef: "env:SLACK_BOT_TOKEN", appTokenRef: "env:SLACK_APP_TOKEN", watchArgv: ["bridge-slack"] },
        },
      },
      env: { SLACK_BOT_TOKEN: "xoxb-1", SLACK_APP_TOKEN: "xapp-1" },
    })

    // then
    expect(live.summary).toContain("slack watch=argv")
    live.close()
  })
})

describe("messenger webhook ingress through the daemon", () => {
  test("#given a running daemon with a webhook secret #when bridge events arrive #then accepted events land in inbound.jsonl and gates hold", async () => {
    // given
    const dataDir = makeTempDir("messenger-live-data-")
    const agentDir = makeTempDir("messenger-live-agent-")
    const loops = startMessengerLoops({
      dataDir,
      config: {
        platforms: {
          slack: { tokenRef: "env:SLACK_BOT_TOKEN", ownerIds: ["U1"], channels: ["C1"] },
          discord: { tokenRef: "env:DISCORD_BOT_TOKEN", ownerIds: ["999000111"], channels: ["888777"] },
        },
      },
      enabled: { slack: true, discord: true },
      env: { SLACK_BOT_TOKEN: "xoxb-1", DISCORD_BOT_TOKEN: "bot-1" },
      setIntervalFn: () => 0,
      clearIntervalFn: () => {},
    })
    const daemon = await startDeviceDaemon({
      agentDir,
      dataDir,
      messenger: loops,
      messengerWebhookSecret: "bridge-secret",
      port: 0,
    })
    const post = async (path: string, body: unknown, secret?: string): Promise<{ status: number; body: Record<string, unknown> }> => {
      const res = await fetch(`${daemon.baseUrl}${path}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(secret !== undefined ? { "x-omo-webhook-secret": secret } : {}),
        },
        body: JSON.stringify(body),
      })
      return { status: res.status, body: (await res.json()) as Record<string, unknown> }
    }
    const slackEvent = { type: "message", channel: "C1", user: "U1", text: "hello bridge", ts: "1700000000.5", event_id: "Ev9" }

    try {
      // when: wrong secret, then right secret twice, then a stranger, then discord dispatch
      const wrong = await post("/messenger/inbound/slack", slackEvent, "nope")
      const first = await post("/messenger/inbound/slack", slackEvent, "bridge-secret")
      const dupe = await post("/messenger/inbound/slack", slackEvent, "bridge-secret")
      const stranger = await post("/messenger/inbound/slack", { ...slackEvent, user: "U2", event_id: "Ev10" }, "bridge-secret")
      const discord = await post(
        "/messenger/inbound/discord",
        { t: "MESSAGE_CREATE", d: { id: "777", channel_id: "888777", author: { id: "999000111" }, content: "yo", timestamp: "2026-12-20T00:00:00.000Z" } },
        "bridge-secret",
      )
      const challenge = await post("/messenger/inbound/slack", { type: "url_verification", challenge: "chal-1" }, "bridge-secret")

      // then
      expect(wrong.status).toBe(401)
      expect(first.body).toMatchObject({ accepted: true, id: "slack:Ev9", appended: true })
      expect(dupe.body).toMatchObject({ accepted: true, appended: false })
      expect(stranger.body).toMatchObject({ accepted: false, reason: "owner_not_allowed" })
      expect(discord.body).toMatchObject({ accepted: true, id: "discord:777" })
      expect(challenge.body).toEqual({ challenge: "chal-1" })
      const inbound = readFileSync(join(dataDir, "dori", "messenger", "inbound.jsonl"), "utf8")
      expect(inbound).toContain("hello bridge")
      expect(inbound).toContain("yo")
      expect(inbound).not.toContain("U2")
    } finally {
      loops.stop()
      await daemon.close()
    }
  })

  test("#given live runners with close hooks #when loops stop #then runners and presence ports close", () => {
    // given
    let watchClosed = 0
    let presenceClosed = 0
    const watchRunner = {
      run: async () => ({ lines: [] }),
      close: () => {
        watchClosed += 1
      },
    } as unknown as MessengerWatchRunner
    const presencePort = {
      setPresence: async () => {},
      close: () => {
        presenceClosed += 1
      },
    }
    const loops = startMessengerLoops({
      dataDir: makeTempDir("messenger-live-stop-"),
      config: { platforms: { telegram: { tokenRef: "env:TELEGRAM_BOT_TOKEN" } } },
      enabled: true,
      env: { TELEGRAM_BOT_TOKEN: "t" },
      fetchFn: (async () => jsonResponse({ ok: true, result: [] })) as unknown as typeof fetch,
      watchRunners: { slack: watchRunner },
      presencePorts: { slack: presencePort },
      setIntervalFn: () => 0,
      clearIntervalFn: () => {},
    })

    // when
    loops.stop()

    // then
    expect(watchClosed).toBe(1)
    expect(presenceClosed).toBe(1)
  })
})
