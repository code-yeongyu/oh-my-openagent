// Live messenger watchers and presence ports (WHATS-NOT-DONE gap 1).
// Default, credential-honest implementations behind the injected ports in
// messenger-loops.ts:
//   - Slack inbound: Socket Mode (apps.connections.open with an app-level
//     token ref, then a websocket whose events_api envelopes are acked and
//     buffered; each watch tick drains the buffer). Requires
//     platforms.slack.appTokenRef; a bot token alone cannot open Socket
//     Mode, so without an app token ref no slack watch runner is built and
//     the loop honestly reports external_watch (the webhook ingress route
//     in messenger-loops.ts/server.ts is the bridge path then).
//   - Discord inbound: a long-lived gateway websocket (Identify with
//     GUILDS | GUILD_MESSAGES | MESSAGE_CONTENT unless overridden) whose
//     MESSAGE_CREATE dispatches are buffered and drained per tick. The
//     MESSAGE_CONTENT intent is privileged and must be enabled for the bot
//     in the developer portal, or Discord closes the gateway and the loop
//     records the failure.
//   - Discord presence shares that gateway connection (opcode 3 updates);
//     Slack presence is a fetch users.setPresence call with the bot token.
//   - An explicit platforms.<p>.watchArgv overrides both live transports
//     with a shell-free argv bridge runner (any external program that
//     prints JSON event lines to stdout per run).
// Token values are loaded from refs at the connection/call boundary only
// (loadTokenFromRef) and never appear in results, errors, or status.

import { spawnSync } from "node:child_process"
import { parseDoriMessengerConfig, type MessengerPlatform } from "../features/dori-messenger.ts"
import { loadTokenFromRef } from "../features/messenger-token.ts"
import {
  buildDiscordPresencePayload,
  type MessengerPresencePayload,
  type MessengerPresencePort,
  type MessengerWatchRunner,
} from "./messenger-loops.ts"

export interface MessengerSocketLike {
  send(data: string): void
  close(code?: number, reason?: string): void
  addEventListener(type: string, listener: (event: { data?: unknown }) => void): void
}

export type MessengerSocketFactory = (url: string) => MessengerSocketLike

export interface ClosableWatchRunner {
  run(input: { platform: MessengerPlatform; argv?: string[] }): Promise<unknown>
  close(): void
}

function defaultSocketFactory(url: string): MessengerSocketLike {
  const ctor = (globalThis as { WebSocket?: unknown })["WebSocket"]
  if (typeof ctor !== "function") {
    throw new Error("WebSocket is not available in this runtime; slack socket mode and discord gateway cannot connect")
  }
  return new (ctor as new (u: string) => MessengerSocketLike)(url)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined
}

function scrub(text: string, secret: string): string {
  return secret === "" ? text : text.split(secret).join("[redacted]")
}

function errorText(err: unknown): string {
  if (err instanceof Error) return err.message
  if (typeof err === "string" && err !== "") return err
  return String(err)
}

function oneLine(text: string): string {
  const out = text.replace(/\s+/g, " ").trim().slice(0, 300)
  return out === "" ? "internal error" : out
}

type TimerHandle = { unref?: () => void }

function unrefTimer(handle: unknown): void {
  try {
    const maybe = handle as TimerHandle | null
    if (maybe !== null && typeof maybe === "object" && typeof maybe.unref === "function") maybe.unref()
  } catch {
    // Timer handles are best effort.
  }
}

interface Waiter {
  resolve(): void
  reject(error: Error): void
  timer: unknown
}

function waitForEvent(
  waiters: Waiter[],
  timeoutMs: number,
  timeoutMessage: string,
): Promise<void> {
  return new Promise<void>((resolvePromise, rejectPromise) => {
    const waiter: Waiter = {
      resolve: () => {
        clearTimeout(waiter.timer as ReturnType<typeof setTimeout>)
        resolvePromise()
      },
      reject: (error: Error) => {
        clearTimeout(waiter.timer as ReturnType<typeof setTimeout>)
        rejectPromise(error)
      },
      timer: setTimeout(() => {
        const index = waiters.indexOf(waiter)
        if (index >= 0) waiters.splice(index, 1)
        rejectPromise(new Error(timeoutMessage))
      }, timeoutMs),
    }
    unrefTimer(waiter.timer)
    waiters.push(waiter)
  })
}

function settleWaiters(waiters: Waiter[], error?: Error): void {
  const pending = waiters.splice(0)
  for (const waiter of pending) {
    if (error !== undefined) waiter.reject(error)
    else waiter.resolve()
  }
}

// ---------------------------------------------------------------------------
// argv bridge watch runner
// ---------------------------------------------------------------------------

export interface ArgvWatchRunnerDeps {
  argv?: readonly string[]
  spawnSyncFn?: typeof spawnSync
  timeoutMs?: number
  maxBuffer?: number
}

/**
 * Watch runner that executes the configured argv shell-free and returns
 * its stdout for the loop's line parser. The argv comes from the per-tick
 * input when present, else from the factory deps (the aggregator passes
 * platforms.<p>.watchArgv here).
 */
export function createArgvWatchRunner(deps: ArgvWatchRunnerDeps = {}): ClosableWatchRunner {
  const spawnFn = deps.spawnSyncFn ?? spawnSync
  const timeoutMs = deps.timeoutMs ?? 30_000
  const maxBuffer = deps.maxBuffer ?? 1024 * 1024
  return {
    async run(input: { platform: MessengerPlatform; argv?: string[] }): Promise<unknown> {
      const argv = input.argv ?? (deps.argv !== undefined ? [...deps.argv] : undefined)
      if (argv === undefined || argv.length === 0 || argv.some((entry) => typeof entry !== "string" || entry === "" || entry.includes("\0"))) {
        throw new Error(`watch argv not configured for ${input.platform}; set platforms.${input.platform}.watchArgv`)
      }
      const binary = argv[0] as string
      const spawned = spawnFn(binary, argv.slice(1), { shell: false, timeout: timeoutMs, maxBuffer, encoding: "utf8" })
      if (spawned.error !== undefined && spawned.error !== null) {
        const code = (spawned.error as { code?: unknown })["code"]
        throw new Error(
          typeof code === "string" && code !== ""
            ? `watch runner failed to start (${code.replace(/\s+/g, " ").trim().slice(0, 64)})`
            : "watch runner failed to start",
        )
      }
      return {
        stdout: typeof spawned.stdout === "string" ? spawned.stdout : "",
        stderr: typeof spawned.stderr === "string" ? spawned.stderr : "",
        status: typeof spawned.status === "number" ? spawned.status : 1,
      }
    },
    close(): void {
      // One-shot processes: nothing to close.
    },
  }
}

// ---------------------------------------------------------------------------
// Slack Socket Mode watch runner
// ---------------------------------------------------------------------------

export interface SlackSocketModeDeps {
  /** App-level token ref (xapp-...). Loaded at connect time only. */
  tokenRef: string
  env?: NodeJS.ProcessEnv
  fetchFn?: typeof fetch
  socketFactory?: MessengerSocketFactory
  apiBase?: string
  connectTimeoutMs?: number
}

export function createSlackSocketModeWatchRunner(deps: SlackSocketModeDeps): ClosableWatchRunner {
  const fetchFn = deps.fetchFn ?? fetch
  const apiBase = (deps.apiBase ?? "https://slack.com/api").replace(/\/+$/, "")
  const socketFactory = deps.socketFactory ?? defaultSocketFactory
  const connectTimeoutMs = deps.connectTimeoutMs ?? 10_000
  let socket: MessengerSocketLike | null = null
  let connecting: Promise<void> | null = null
  let closed = false
  const buffered: unknown[] = []
  const openWaiters: Waiter[] = []

  const onMessage = (event: { data?: unknown }): void => {
    const raw = event.data
    if (typeof raw !== "string") return
    let parsed: unknown
    try {
      parsed = JSON.parse(raw) as unknown
    } catch {
      return
    }
    if (!isRecord(parsed)) return
    const envelopeId = parsed["envelope_id"]
    if (typeof envelopeId === "string" && envelopeId !== "" && socket !== null) {
      try {
        socket.send(JSON.stringify({ envelope_id: envelopeId }))
      } catch {
        // A failed ack surfaces as a Slack redelivery, never a crash here.
      }
    }
    if (parsed["type"] === "events_api" && isRecord(parsed["event"])) {
      buffered.push(parsed["event"])
    }
    if (parsed["type"] === "disconnect") {
      try {
        socket?.close()
      } catch {
        // Closing is best effort.
      }
      socket = null
    }
  }

  const ensureConnected = async (): Promise<void> => {
    if (closed) throw new Error("slack socket mode watch runner is closed")
    if (socket !== null) return
    if (connecting !== null) return connecting
    connecting = (async (): Promise<void> => {
      let token: string
      try {
        token = loadTokenFromRef(deps.tokenRef, deps.env)
      } catch (err) {
        throw new Error(oneLine(scrub(errorText(err), "")))
      }
      let payload: unknown
      try {
        const res = await fetchFn(`${apiBase}/apps.connections.open`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: "{}",
        })
        try {
          payload = await res.json()
        } catch {
          payload = undefined
        }
        if (res.status < 200 || res.status >= 300) {
          throw new Error(`slack apps.connections.open failed with status ${res.status}`)
        }
      } catch (err) {
        throw new Error(oneLine(scrub(errorText(err), token)))
      }
      const url = isRecord(payload) && payload["ok"] === true ? nonEmptyString(payload["url"]) : undefined
      if (url === undefined) {
        const apiError = isRecord(payload) ? nonEmptyString(payload["error"]) : undefined
        throw new Error(
          oneLine(scrub(`slack apps.connections.open refused${apiError !== undefined ? `: ${apiError}` : ""}`, token)),
        )
      }
      let ws: MessengerSocketLike
      try {
        ws = socketFactory(url)
      } catch (err) {
        throw new Error(oneLine(scrub(errorText(err), token)))
      }
      socket = ws
      ws.addEventListener("message", onMessage)
      ws.addEventListener("open", () => settleWaiters(openWaiters))
      const failEarly = (event: { data?: unknown }): void => {
        void event
        if (socket === ws && openWaiters.length > 0) {
          socket = null
          settleWaiters(openWaiters, new Error("slack socket mode websocket closed before open"))
        }
      }
      ws.addEventListener("close", failEarly)
      ws.addEventListener("error", failEarly)
      await waitForEvent(openWaiters, connectTimeoutMs, "slack socket mode websocket did not open in time")
    })()
    try {
      await connecting
    } finally {
      connecting = null
    }
  }

  return {
    async run(): Promise<unknown> {
      await ensureConnected()
      const drained = buffered.splice(0)
      return { lines: drained.map((event) => JSON.stringify(event)) }
    },
    close(): void {
      closed = true
      settleWaiters(openWaiters, new Error("slack socket mode watch runner closed"))
      try {
        socket?.close()
      } catch {
        // Closing is best effort.
      }
      socket = null
      buffered.splice(0)
    },
  }
}

// ---------------------------------------------------------------------------
// Slack fetch presence port
// ---------------------------------------------------------------------------

export interface SlackPresenceDeps {
  tokenRef: string
  env?: NodeJS.ProcessEnv
  fetchFn?: typeof fetch
  apiBase?: string
}

export function createSlackFetchPresencePort(deps: SlackPresenceDeps): MessengerPresencePort {
  const fetchFn = deps.fetchFn ?? fetch
  const apiBase = (deps.apiBase ?? "https://slack.com/api").replace(/\/+$/, "")
  return {
    async setPresence(payload: MessengerPresencePayload): Promise<void> {
      const presence = "presence" in payload ? nonEmptyString(payload.presence) : undefined
      if (presence !== "active" && presence !== "away") {
        throw new Error("slack presence payload must carry presence active or away")
      }
      const token = loadTokenFromRef(deps.tokenRef, deps.env)
      let res: Response
      let body: unknown
      try {
        res = await fetchFn(`${apiBase}/users.setPresence`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ presence }),
        })
        try {
          body = await res.json()
        } catch {
          body = undefined
        }
      } catch (err) {
        throw new Error(oneLine(scrub(errorText(err), token)))
      }
      if (res.status < 200 || res.status >= 300 || !isRecord(body) || body["ok"] !== true) {
        const apiError = isRecord(body) ? nonEmptyString(body["error"]) : undefined
        throw new Error(
          oneLine(scrub(`slack users.setPresence failed with status ${res.status}${apiError !== undefined ? `: ${apiError}` : ""}`, token)),
        )
      }
    },
  }
}

// ---------------------------------------------------------------------------
// Discord gateway connection (watch buffer + presence on one socket)
// ---------------------------------------------------------------------------

export const DISCORD_DEFAULT_INTENTS = 1 | 512 | 32768

export interface DiscordGatewayDeps {
  tokenRef: string
  env?: NodeJS.ProcessEnv
  socketFactory?: MessengerSocketFactory
  gatewayUrl?: string
  intents?: number
  readyTimeoutMs?: number
  setIntervalFn?: (callback: () => void, ms: number) => unknown
  clearIntervalFn?: (handle: unknown) => void
}

export interface DiscordGatewayHandle {
  watchRunner: ClosableWatchRunner
  presencePort: MessengerPresencePort
  close(): void
}

export function createDiscordGatewayHandle(deps: DiscordGatewayDeps): DiscordGatewayHandle {
  const gatewayUrl = deps.gatewayUrl ?? "wss://gateway.discord.gg/?v=10&encoding=json"
  const intents = deps.intents ?? DISCORD_DEFAULT_INTENTS
  const socketFactory = deps.socketFactory ?? defaultSocketFactory
  const readyTimeoutMs = deps.readyTimeoutMs ?? 15_000
  const setIntervalFn = deps.setIntervalFn ?? ((callback: () => void, ms: number) => setInterval(callback, ms))
  const clearIntervalFn = deps.clearIntervalFn ?? ((handle: unknown) => clearInterval(handle as ReturnType<typeof setInterval>))
  let socket: MessengerSocketLike | null = null
  let connecting: Promise<void> | null = null
  let ready = false
  let closed = false
  let sequence: number | null = null
  let heartbeatHandle: unknown = null
  let lastToken = ""
  const buffered: unknown[] = []
  const readyWaiters: Waiter[] = []

  const stopHeartbeat = (): void => {
    if (heartbeatHandle !== null) {
      try {
        clearIntervalFn(heartbeatHandle)
      } catch {
        // Clearing is best effort.
      }
      heartbeatHandle = null
    }
  }

  const dropSocket = (): void => {
    stopHeartbeat()
    ready = false
    socket = null
  }

  const onMessage = (event: { data?: unknown }): void => {
    const raw = event.data
    if (typeof raw !== "string" || socket === null) return
    let parsed: unknown
    try {
      parsed = JSON.parse(raw) as unknown
    } catch {
      return
    }
    if (!isRecord(parsed)) return
    const seq = parsed["s"]
    if (typeof seq === "number" && Number.isFinite(seq)) sequence = seq
    const op = parsed["op"]
    const data = parsed["d"]
    if (op === 10 && isRecord(data)) {
      const intervalRaw = data["heartbeat_interval"]
      const interval =
        typeof intervalRaw === "number" && Number.isFinite(intervalRaw) && intervalRaw > 0 ? intervalRaw : 41_250
      stopHeartbeat()
      heartbeatHandle = setIntervalFn(() => {
        try {
          socket?.send(JSON.stringify({ op: 1, d: sequence }))
        } catch {
          // A failed heartbeat surfaces as a gateway close.
        }
      }, interval)
      unrefTimer(heartbeatHandle)
      try {
        socket.send(
          JSON.stringify({
            op: 2,
            d: {
              token: lastToken,
              intents,
              properties: { os: "linux", browser: "omo-port", device: "omo-port" },
            },
          }),
        )
      } catch {
        // Send failure surfaces on the next tick as a connect failure.
      }
      return
    }
    if (op === 0 && parsed["t"] === "READY") {
      ready = true
      settleWaiters(readyWaiters)
      return
    }
    if (op === 0 && parsed["t"] === "MESSAGE_CREATE" && isRecord(data)) {
      buffered.push(data)
      return
    }
    if (op === 7 || op === 9) {
      try {
        socket.close()
      } catch {
        // Closing is best effort.
      }
      dropSocket()
    }
  }

  const ensureConnected = async (): Promise<void> => {
    if (closed) throw new Error("discord gateway handle is closed")
    if (ready && socket !== null) return
    if (connecting !== null) return connecting
    connecting = (async (): Promise<void> => {
      let token: string
      try {
        token = loadTokenFromRef(deps.tokenRef, deps.env)
      } catch (err) {
        throw new Error(oneLine(errorText(err)))
      }
      lastToken = token
      let ws: MessengerSocketLike
      try {
        ws = socketFactory(gatewayUrl)
      } catch (err) {
        throw new Error(oneLine(scrub(errorText(err), token)))
      }
      socket = ws
      ws.addEventListener("message", onMessage)
      const failEarly = (event: { data?: unknown }): void => {
        void event
        if (socket === ws && !ready) {
          dropSocket()
          settleWaiters(readyWaiters, new Error("discord gateway websocket closed before READY"))
        }
      }
      ws.addEventListener("close", failEarly)
      ws.addEventListener("error", failEarly)
      try {
        await waitForEvent(readyWaiters, readyTimeoutMs, "discord gateway did not become ready in time")
      } catch (err) {
        try {
          ws.close()
        } catch {
          // Closing is best effort.
        }
        if (socket === ws) dropSocket()
        throw new Error(oneLine(scrub(errorText(err), token)))
      }
    })()
    try {
      await connecting
    } finally {
      connecting = null
    }
  }

  const close = (): void => {
    closed = true
    settleWaiters(readyWaiters, new Error("discord gateway handle closed"))
    stopHeartbeat()
    try {
      socket?.close()
    } catch {
      // Closing is best effort.
    }
    socket = null
    ready = false
    buffered.splice(0)
  }

  return {
    watchRunner: {
      async run(): Promise<unknown> {
        await ensureConnected()
        const drained = buffered.splice(0)
        return { lines: drained.map((event) => JSON.stringify(event)) }
      },
      close,
    },
    presencePort: {
      async setPresence(payload: MessengerPresencePayload): Promise<void> {
        const status = "status" in payload ? nonEmptyString(payload.status) : undefined
        if (status === undefined) {
          throw new Error("discord presence payload must carry a status")
        }
        // Validate against the canonical status vocabulary (throws usage).
        buildDiscordPresencePayload(status)
        await ensureConnected()
        if (socket === null) throw new Error("discord gateway is not connected")
        socket.send(JSON.stringify({ op: 3, d: { since: null, activities: [], status, afk: false } }))
      },
    },
    close,
  }
}

// ---------------------------------------------------------------------------
// Aggregator: build the live watchers/presence from a messenger config
// section. Section shape extends parseDoriMessengerConfig with refs-only
// extras per platform: appTokenRef (slack), watchArgv, watch ("socket" |
// "gateway" | "argv"), presence (boolean, default true), gatewayIntents.
// ---------------------------------------------------------------------------

export interface MessengerLiveDeps {
  config?: unknown
  env?: NodeJS.ProcessEnv
  fetchFn?: typeof fetch
  socketFactory?: MessengerSocketFactory
  tokenRefs?: Partial<Record<MessengerPlatform, string>>
  /** Test seam forwarded to the Discord gateway handle. */
  discordReadyTimeoutMs?: number
}

export interface MessengerLiveWatchers {
  watchRunners: Partial<Record<MessengerPlatform, MessengerWatchRunner>>
  presencePorts: Partial<Record<MessengerPlatform, MessengerPresencePort>>
  /** Short human summary lines for daemon serve output. */
  summary: string[]
  close(): void
}

interface LiveCloser {
  close(): void
}

export function createDefaultMessengerWatchers(deps: MessengerLiveDeps = {}): MessengerLiveWatchers {
  const env = deps.env ?? process.env
  const fetchFn = deps.fetchFn ?? fetch
  const parsed = parseDoriMessengerConfig(deps.config ?? {})
  const root: Record<string, unknown> = isRecord(deps.config) ? deps.config : {}
  const sectionPlatforms: Record<string, unknown> = isRecord(root["platforms"]) ? root["platforms"] : {}
  const platformRaw = (platform: MessengerPlatform): Record<string, unknown> => {
    const raw = sectionPlatforms[platform]
    return isRecord(raw) ? raw : {}
  }
  const tokenRefOf = (platform: MessengerPlatform): string | undefined =>
    nonEmptyString(deps.tokenRefs?.[platform]) ?? parsed.platforms?.[platform]?.tokenRef
  const watchArgvOf = (platform: MessengerPlatform): string[] | undefined => {
    const raw = platformRaw(platform)["watchArgv"]
    if (!Array.isArray(raw)) return undefined
    const argv = raw.filter((entry): entry is string => typeof entry === "string" && entry !== "")
    return argv.length > 0 ? argv : undefined
  }
  const presenceEnabledOf = (platform: MessengerPlatform): boolean => platformRaw(platform)["presence"] !== false

  const watchRunners: Partial<Record<MessengerPlatform, MessengerWatchRunner>> = {}
  const presencePorts: Partial<Record<MessengerPlatform, MessengerPresencePort>> = {}
  const summary: string[] = []
  const closers: LiveCloser[] = []
  const track = <T extends LiveCloser>(closer: T): T => {
    closers.push(closer)
    return closer
  }

  // Slack: argv bridge wins, then Socket Mode with an app token ref.
  const slackWatchArgv = watchArgvOf("slack")
  const slackAppTokenRef = nonEmptyString(platformRaw("slack")["appTokenRef"])
  if (slackWatchArgv !== undefined) {
    watchRunners.slack = track(createArgvWatchRunner({ argv: slackWatchArgv }))
    summary.push("slack watch=argv")
  } else if (slackAppTokenRef !== undefined) {
    watchRunners.slack = track(
      createSlackSocketModeWatchRunner({
        tokenRef: slackAppTokenRef,
        env,
        fetchFn,
        ...(deps.socketFactory !== undefined ? { socketFactory: deps.socketFactory } : {}),
      }),
    )
    summary.push("slack watch=socket-mode")
  }
  const slackTokenRef = tokenRefOf("slack")
  if (slackTokenRef !== undefined && presenceEnabledOf("slack")) {
    presencePorts.slack = createSlackFetchPresencePort({ tokenRef: slackTokenRef, env, fetchFn })
    summary.push("slack presence=fetch")
  }

  // Discord: argv bridge wins; otherwise one gateway handle serves both
  // the watch buffer and presence updates.
  const discordWatchArgv = watchArgvOf("discord")
  const discordTokenRef = tokenRefOf("discord")
  const discordRawIntents = platformRaw("discord")["gatewayIntents"]
  const discordIntents =
    typeof discordRawIntents === "number" && Number.isFinite(discordRawIntents) && discordRawIntents >= 0
      ? Math.floor(discordRawIntents)
      : undefined
  if (discordWatchArgv !== undefined) {
    watchRunners.discord = track(createArgvWatchRunner({ argv: discordWatchArgv }))
    summary.push("discord watch=argv")
    if (discordTokenRef !== undefined && presenceEnabledOf("discord")) {
      const handle = track(
        createDiscordGatewayHandle({
          tokenRef: discordTokenRef,
          env,
          ...(deps.socketFactory !== undefined ? { socketFactory: deps.socketFactory } : {}),
          ...(discordIntents !== undefined ? { intents: discordIntents } : {}),
          ...(deps.discordReadyTimeoutMs !== undefined ? { readyTimeoutMs: deps.discordReadyTimeoutMs } : {}),
        }),
      )
      presencePorts.discord = handle.presencePort
      summary.push("discord presence=gateway")
    }
  } else if (discordTokenRef !== undefined) {
    const handle = track(
      createDiscordGatewayHandle({
        tokenRef: discordTokenRef,
        env,
        ...(deps.socketFactory !== undefined ? { socketFactory: deps.socketFactory } : {}),
        ...(discordIntents !== undefined ? { intents: discordIntents } : {}),
        ...(deps.discordReadyTimeoutMs !== undefined ? { readyTimeoutMs: deps.discordReadyTimeoutMs } : {}),
      }),
    )
    watchRunners.discord = handle.watchRunner
    summary.push("discord watch=gateway")
    if (presenceEnabledOf("discord")) {
      presencePorts.discord = handle.presencePort
      summary.push("discord presence=gateway")
    }
  }

  const telegramWatchArgv = watchArgvOf("telegram")
  if (telegramWatchArgv !== undefined) {
    // Telegram polling needs no watch runner; an argv here is recorded in
    // the summary only, the poll loop remains the telegram inbound path.
    summary.push("telegram watch=argv(ignored; poll is the telegram path)")
  }

  let closed = false
  return {
    watchRunners,
    presencePorts,
    summary,
    close(): void {
      if (closed) return
      closed = true
      for (const closer of closers) {
        try {
          closer.close()
        } catch {
          // Closing is best effort; other closers still run.
        }
      }
    },
  }
}
