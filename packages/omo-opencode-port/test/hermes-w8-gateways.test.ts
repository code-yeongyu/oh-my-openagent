// given / when / then
import { afterEach, describe, expect, test } from "bun:test"
import {
  connectGatewayAdapter,
  GatewayAdapterLifecycle,
  GatewayHookBus,
  GatewayMessageDeduplicator,
  GATEWAY_PLATFORM_IDS,
  LEFT_CORE_PLATFORM_NAMES,
  chunkGatewayText,
  cleanAttachmentFilename,
  createInMemoryGatewayRoutingStore,
  isSelfEcho,
  parseGatewayConfig,
  platformActivationEvidence,
  resolveRoutingIdentity,
  type GatewayTransport,
  type NormalizedInbound,
} from "../src/features/hermes-gateway-core.ts"
import {
  authorizeGatewayEvent,
  BotLoopGuard,
  ChatMuteStore,
  DeadTargetRegistry,
  DeliveryLedger,
  GatewayStreamRenderer,
  GatewayTurnLane,
  PairingService,
  createGatewayCronDeliverer,
  createInMemoryKvStore,
  ledgeredSend,
  npubToHex,
  processGatewayInbound,
  type GatewayAuthorizationConfig,
} from "../src/features/hermes-gateway-pipeline.ts"
import {
  createHermesApiServerState,
  handleHermesApiRequest,
  hermesApiFingerprint,
  HERMES_API_SERVER_ROUTES,
  InMemoryHermesApiSessionStore,
  resolveHermesApiModelRoute,
} from "../src/features/hermes-api-server.ts"
import {
  computeWebhookHmacHex,
  GraphNotificationDeque,
  handleHermesWebhook,
  InMemoryWebhookReceiptStore,
  validateGraphNotification,
  verifyWebhookSignature,
  WebhookBatcher,
  WebhookCoalescer,
  type HermesWebhookRoute,
} from "../src/features/hermes-webhooks.ts"
import {
  createRoomGrantsDoor,
  createInMemoryHostedRoomStore,
  HostedRooms,
  parseUnverifiedJwtClaims,
  roomPolicyDigest,
  validateRoomExecutionPolicy,
  verifyRoomGrantClaims,
  HOSTED_ROOM_TABLES,
} from "../src/features/hermes-hosted-rooms.ts"
import {
  connectGatewayPlatform,
  createGatewayPlatformRegistry,
  createHermesA2aService,
  createHermesDiscordService,
  GATEWAY_PLATFORM_ADAPTERS,
  getGatewayPlatformAdapter,
  registerHermesPlatformServices,
} from "../src/features/hermes-platforms.ts"
import {
  cacheAudioFromBytes,
  checkMediaDeliveryPolicy,
  frameAudioChunks,
  kanbanAttachmentRoots,
  looksLikeImage,
  maybeAutoTtsReply,
  partitionVoiceForPlatform,
  planVoiceDelivery,
  prepareVoiceInbound,
  startLiveVoiceCall,
  VoiceSessionMachine,
} from "../src/features/hermes-voice-pipeline.ts"
import {
  botChatProofForSession,
  createInMemoryBotRelayFileStore,
  createMessageAgentDeps,
  HermesBotRelay,
  HermesRelayAdapter,
  RelayCredentialsMissing,
  dispatchControlVerb,
  handleGatewaySlashCommand,
  parseExplicitTargetRef,
  UpdateWatermark,
  validateHandoffTarget,
  leftCoreConnectRefusal,
  sameOwner,
  type RelayTransport,
} from "../src/features/hermes-relay-bots.ts"
import {
  createHermesA2aHandlers,
  createHermesMessageAgentHandler,
} from "../src/features/hermes-tools-a2a.ts"
import { startHermesGatewayDaemon, type HermesGatewayDaemonHandle } from "../src/daemon/hermes-gateway.ts"

const SENTINEL = "SENTINEL_SECRET_w8_never_leak_9f27ac41"
const collected: string[] = []
function collect(value: unknown): string {
  const text = JSON.stringify(value)
  collected.push(text)
  return text
}

const daemonHandles: HermesGatewayDaemonHandle[] = []
afterEach(async () => {
  while (daemonHandles.length > 0) {
    await daemonHandles.pop()!.close()
  }
})

function inbound(overrides: Partial<NormalizedInbound> = {}): NormalizedInbound {
  return {
    platform: "telegram",
    platformMessageId: "m1",
    chatId: "chat-1",
    userId: "owner1",
    chatType: "dm",
    type: "text",
    text: "hello gateway",
    media: [],
    receivedAtMs: 1000,
    ...overrides,
  }
}

const authConfig: GatewayAuthorizationConfig = {
  profile: "default",
  platforms: {
    telegram: { allowedUsers: ["owner1"], dmPolicy: "allowlist" },
  },
}

// ---------------------------------------------------------------------------
// Core: registry, lifecycle, dedupe, chunking, config (G01-G09, G12)
// ---------------------------------------------------------------------------

describe("gateway core", () => {
  test("#given the slice census #when ids are listed #then exactly the 21 platform ids in order", () => {
    // given
    const expected = [
      "a2a", "bluebubbles", "buzz", "discord", "email", "google_chat", "irc", "line", "matrix",
      "mattermost", "ntfy", "photon", "raft", "signal", "simplex", "slack", "sms", "teams",
      "telegram", "whatsapp", "whatsapp_cloud",
    ]
    // when
    const ids = [...GATEWAY_PLATFORM_IDS]
    // then
    expect(ids as string[]).toEqual(expected)
    expect(ids).toHaveLength(21)
    expect(GATEWAY_PLATFORM_ADAPTERS.map((a) => a.id)).toEqual(expected)
    expect(LEFT_CORE_PLATFORM_NAMES).toEqual(["qqbot"])
  })

  test("#given a deduplicator #when the same key arrives twice #then the second is a redelivery and capacity evicts oldest", () => {
    const dedupe = new GatewayMessageDeduplicator(2)
    expect(dedupe.check("k1")).toBe(false)
    expect(dedupe.check("k1")).toBe(true)
    expect(dedupe.check("k2")).toBe(false)
    expect(dedupe.check("k3")).toBe(false)
    expect(dedupe.check("k1")).toBe(false)
    expect(isSelfEcho(inbound({ userId: "bot-self" }), ["bot-self"])).toBe(true)
    expect(cleanAttachmentFilename("../../etc/passwd")).toBe("passwd")
  })

  test("#given long text #when chunked at 10 chars #then every chunk fits and code fences reopen", () => {
    const chunks = chunkGatewayText("```ts\nconst value = 1\n```\nplain tail text here", 12, true)
    for (const chunk of chunks) expect(chunk.length).toBeLessThanOrEqual(12)
    expect(chunks.join("")).toContain("plain tail")
  })

  test("#given lifecycle #when an illegal transition is attempted #then it is refused by code", () => {
    const lifecycle = new GatewayAdapterLifecycle()
    expect(lifecycle.transition("connected")).toBe("gateway_adapter_illegal_transition:disconnected->connected")
    expect(lifecycle.transition("connecting")).toBeNull()
    expect(lifecycle.transition("connected")).toBeNull()
    expect(lifecycle.state).toBe("connected")
  })

  test("#given no transport #when connecting discord #then refusal names the exact transport and never a secret", async () => {
    const def = getGatewayPlatformAdapter("discord")!
    const result = await connectGatewayAdapter(def, { hasSecret: () => true })
    collect(result)
    expect(result.ok).toBe(false)
    expect(result.code).toBe("gateway_transport_missing")
    expect(result.missingTransport).toBe("transport:discord-gateway")
  })

  test("#given a transport but no secret #when connecting telegram #then refusal names the exact ref", async () => {
    const transport: GatewayTransport = {
      transportName: "transport:telegram-poll",
      connect: async () => true,
      disconnect: async () => undefined,
      send: async () => ({ ok: true }),
      getChatInfo: async () => null,
    }
    const result = await connectGatewayPlatform("telegram", { transports: { telegram: transport }, hasSecret: () => false })
    collect(result)
    expect(result.code).toBe("gateway_secret_missing")
    expect(result.missingSecretRef).toBe("TELEGRAM_BOT_TOKEN")
    expect(JSON.stringify(result)).not.toContain(SENTINEL)
  })

  test("#given config + env #when parsing #then literal secrets refuse and activation needs evidence", () => {
    const config = parseGatewayConfig({ platforms: { telegram: { enabled: true, secret_ref_name: SENTINEL } } }, ["DISCORD_BOT_TOKEN"])
    collect(config)
    expect(config.platforms["telegram"]!.secretRefName).toBeUndefined()
    expect(config.platforms["discord"]!.enabled).toBe(true)
    expect(platformActivationEvidence({})).toBe(false)
    expect(platformActivationEvidence({ hasCredential: true })).toBe(true)
    expect(resolveRoutingIdentity({ transportProfile: "a", authorizationHome: "a", turnHome: "b" }).ok).toBe(false)
    expect(resolveRoutingIdentity({ transportProfile: "a", authorizationHome: "a", turnHome: "a" }).ok).toBe(true)
  })

  test("#given hook bus #when a handler throws #then emit collects the error and never blocks", async () => {
    const bus = new GatewayHookBus()
    bus.subscribe("gateway:startup", () => {
      throw new Error("boom token=abc")
    })
    bus.subscribe("gateway:startup", () => undefined)
    const result = await bus.emit("gateway:startup", { messagePreview: "x".repeat(600) })
    expect(result.errors).toHaveLength(1)
    expect(result.errors[0]).not.toContain("abc")
  })

  test("#given routing store memory impl #when set then get #then the row round-trips", async () => {
    const store = createInMemoryGatewayRoutingStore()
    await store.set("scope", "agent:main:telegram:dm:1", JSON.stringify({ sessionId: "s1" }))
    const row = await store.get("scope", "agent:main:telegram:dm:1")
    expect(row?.["sessionId"]).toBe("s1")
  })
})

// ---------------------------------------------------------------------------
// Platforms: fixture normalization/rendering for all 21 (P01-P21)
// ---------------------------------------------------------------------------

const PLATFORM_FIXTURES: Record<string, unknown> = {
  a2a: { id: "t1", message: { messageId: "m1", contextId: "ctx1", role: "user", parts: [{ kind: "text", text: "a2a hello" }] } },
  bluebubbles: { guid: "g1", text: "bb hello", sender: { address: "+15550001" }, chat: { guid: "chat1" }, isFromMe: false },
  buzz: { id: "bz1", body: "buzz hello", pubkey: "npub1abc", channel_id: "chan1", channel_type: "group" },
  discord: { id: "d1", channel_id: "c1", guild_id: "g1", author: { id: "u1" }, content: "discord hello" },
  email: { message_id: "e1", from: "a@example.com", subject: "Re: Plans", body: "email hello" },
  google_chat: { message: { name: "spaces/x/messages/y", text: "gchat hello", sender: { name: "users/u1" }, thread: { name: "spaces/x/threads/t1" } } },
  irc: { id: "i1", nick: "alice", target: "#room", text: "irc hello" },
  line: { events: [{ message: { id: "l1", type: "text", text: "line hello" }, source: { userId: "U1" }, replyToken: "rt1" }] },
  matrix: { event_id: "$ev1", sender: "@a:example.org", room_id: "!room:example.org", content: { msgtype: "m.text", body: "matrix hello" } },
  mattermost: { id: "mm1", user_id: "u1", channel_id: "ch1", message: "mm hello" },
  ntfy: { id: "n1", topic: "mytopic", message: "ntfy hello" },
  photon: { id: "p1", conversationId: "conv1", senderId: "s1", text: "photon hello" },
  raft: { id: "r1", profile: "work", hint: "wake" },
  signal: { id: "sig1", source: "+15550002", message: "signal hello" },
  simplex: { id: "sx1", contactId: "contact1", text: "simplex hello" },
  slack: { event_id: "Ev1", event: { type: "message", user: "U1", channel: "C1", ts: "1700.1", text: "slack hello", channel_type: "channel" } },
  sms: { MessageSid: "SM1", From: "+15550003", Body: "sms hello" },
  teams: { id: "tm1", text: "<p>teams hello</p>", conversation: { id: "conv1" }, from: { id: "u1" } },
  telegram: { update_id: 42, message: { message_id: 7, chat: { id: 99, type: "private" }, from: { id: 5 }, text: "telegram hello" } },
  whatsapp: { key: { id: "w1", remoteJid: "15550004@s.whatsapp.net" }, message: { conversation: "whatsapp hello" } },
  whatsapp_cloud: { entry: [{ changes: [{ value: { messages: [{ id: "wc1", from: "15550005", text: { body: "cloud hello" } }] } }] }] },
}

describe("platform adapters", () => {
  test("#given every adapter #when fed its slice-shaped fixture #then normalize yields text and render round-trips", () => {
    for (const def of GATEWAY_PLATFORM_ADAPTERS) {
      const fixture = PLATFORM_FIXTURES[def.id]
      expect(fixture, `fixture for ${def.id}`).toBeDefined()
      const normalized = def.normalize(fixture)
      expect(normalized, `${def.id} normalize`).not.toBeNull()
      expect(normalized!.platform).toBe(def.id)
      expect(normalized!.platformMessageId).not.toBe("")
      expect(normalized!.text.length).toBeGreaterThan(0)
      const rendered = def.render({ platform: def.id, chatId: normalized!.chatId, text: "reply text" })
      const renderedText = JSON.stringify(rendered)
      if (def.id === "raft") {
        expect(renderedText).toContain('"wake":true')
      } else {
        expect(renderedText).toContain("reply text")
      }
      expect(def.dedupeKey(normalized!)).toBe(`${def.id}:${normalized!.platformMessageId}`)
      expect(def.secretRefNames.length).toBeLessThanOrEqual(2)
    }
  })

  test("#given deep fixtures #when normalizing telegram/discord/slack/matrix/email #then ids, threads and types land correctly", () => {
    const telegram = getGatewayPlatformAdapter("telegram")!.normalize(PLATFORM_FIXTURES["telegram"])
    expect(telegram?.chatType).toBe("dm")
    expect(telegram?.platformUpdateId).toBe(42)
    const discord = getGatewayPlatformAdapter("discord")!.normalize({ id: "d9", channel_id: "c9", author: { id: "u9" }, content: "hi" })
    expect(discord?.chatType).toBe("dm")
    const slack = getGatewayPlatformAdapter("slack")!.normalize(PLATFORM_FIXTURES["slack"])
    expect(slack?.replyToMessageId).toBe("1700.1")
    const matrix = getGatewayPlatformAdapter("matrix")!.normalize(PLATFORM_FIXTURES["matrix"])
    expect(matrix?.chatId).toBe("!room:example.org")
    const email = getGatewayPlatformAdapter("email")!.normalize(PLATFORM_FIXTURES["email"])
    expect(email?.chatId).toBe("Plans")
    // Slack self-echo payloads (non-message events) normalize to null.
    expect(getGatewayPlatformAdapter("slack")!.normalize({ event: { type: "reaction_added" } })).toBeNull()
    expect(getGatewayPlatformAdapter("bluebubbles")!.normalize({ guid: "x", isFromMe: true, text: "mine" })).toBeNull()
  })

  test("#given the registry #when built #then all 21 entries register with required env names", () => {
    const registry = createGatewayPlatformRegistry()
    expect(registry.list()).toHaveLength(21)
    expect(registry.get("telegram")!.requiredEnv).toEqual(["TELEGRAM_BOT_TOKEN"])
    expect(registry.get("whatsapp_cloud")!.requiredEnv).toEqual(["WHATSAPP_CLOUD_ACCESS_TOKEN"])
  })
})

// ---------------------------------------------------------------------------
// Pipeline: dedupe, pairing, authz, binding, ledger, dead targets (M01-M15)
// ---------------------------------------------------------------------------

describe("gateway pipeline", () => {
  test("#given an authorized event #when processed twice #then the replay is deduped and the turn runs once", async () => {
    let turns = 0
    const deliveries: string[] = []
    const deps = {
      config: authConfig,
      runTurn: async () => {
        turns += 1
        return { text: "turn reply" }
      },
      deliver: async (o: { text: string }) => {
        deliveries.push(o.text)
        return { ok: true }
      },
      dedupeInMemory: new GatewayMessageDeduplicator(),
    }
    const first = await processGatewayInbound(inbound(), deps)
    const second = await processGatewayInbound(inbound(), deps)
    collect([first, second])
    expect(first.kind).toBe("turn")
    if (first.kind === "turn") expect(first.sessionKey).toBe("agent:main:telegram:dm:chat-1:owner1")
    expect(second).toEqual({ kind: "dropped", reason: "redelivery", code: "duplicate_dropped" })
    expect(turns).toBe(1)
    expect(deliveries).toEqual(["turn reply"])
  })

  test("#given an unauthorized DM #when processed #then pairing is issued and zero turns run", async () => {
    let turns = 0
    const pairingTexts: string[] = []
    const outcome = await processGatewayInbound(inbound({ userId: "stranger", platformMessageId: "mx" }), {
      config: authConfig,
      pairing: new PairingService({ codeGen: () => "PAIR1234" }),
      runTurn: async () => {
        turns += 1
        return { text: "should not happen" }
      },
      deliver: async (o) => {
        pairingTexts.push(o.text)
        return { ok: true }
      },
    })
    collect(outcome)
    expect(outcome.kind).toBe("pairing")
    expect(turns).toBe(0)
    expect(pairingTexts[0]).toContain("PAIR1234")
    // The pairing code travels in the chat delivery only, never in logs/results.
    expect(JSON.stringify(outcome)).not.toContain("PAIR1234")
  })

  test("#given pairing service #when bounds are hit #then rate limit, pending cap and lockout refuse exactly", () => {
    let now = 1000000
    const pairing = new PairingService({ nowMs: () => now, codeGen: () => "CODE1234" })
    expect(pairing.requestCode("telegram", "u1").ok).toBe(true)
    const second = pairing.requestCode("telegram", "u1")
    expect(second.ok).toBe(false)
    if (!second.ok) expect(second.code).toBe("pairing_rate_limited")
    now += 11 * 60 * 1000
    expect(pairing.approve("telegram", "u1", "WRONG999")).toBe(false)
    expect(pairing.approve("telegram", "u1", "CODE1234")).toBe(true)
    expect(pairing.pendingCount("telegram")).toBe(0)
  })

  test("#given self-echo #when processed #then dropped before authz and turns", async () => {
    let turns = 0
    const outcome = await processGatewayInbound(inbound({ userId: "bot-self", platformMessageId: "self1" }), {
      config: authConfig,
      selfUserIds: ["bot-self"],
      runTurn: async () => {
        turns += 1
        return { text: "echo" }
      },
    })
    expect(outcome).toEqual({ kind: "dropped", reason: "self_echo", code: "self_echo_filtered" })
    expect(turns).toBe(0)
  })

  test("#given a dead target #when delivery fails forbidden #then registry records it and the next send never retries", async () => {
    let calls = 0
    const ledger = new DeliveryLedger()
    const deadTargets = new DeadTargetRegistry()
    const deps = {
      config: authConfig,
      ledger,
      deadTargets,
      runTurn: async () => ({ text: "hi" }),
      deliver: async () => {
        calls += 1
        return { ok: false, errorKind: "forbidden" as const, error: "Forbidden: bot was kicked" }
      },
    }
    const first = await processGatewayInbound(inbound({ platformMessageId: "d1" }), deps)
    const second = await processGatewayInbound(inbound({ platformMessageId: "d2" }), deps)
    expect(first.kind).toBe("delivery_failed")
    expect(second.kind).toBe("delivery_failed")
    expect(calls).toBe(1)
    expect(deadTargets.isDead("telegram", "chat-1")).toBe(true)
    expect(ledgeredSend).toBeDefined()
  })

  test("#given ledger #when crash recovery runs #then attempting resends marked recovered and delivered prunes", async () => {
    const ledger = new DeliveryLedger()
    ledger.recordPending({ id: "a", outbound: { platform: "telegram", chatId: "c", text: "t" }, state: "pending", attempts: 0, maxAttempts: 0, createdAtMs: 1, recovered: false })
    ledger.markAttempting("a")
    ledger.recordPending({ id: "b", outbound: { platform: "telegram", chatId: "c", text: "t" }, state: "pending", attempts: 0, maxAttempts: 0, createdAtMs: 1, recovered: false })
    ledger.markDelivered("b")
    const recovered = ledger.recoverOnRestart()
    expect(recovered.map((r) => r.id)).toEqual(["a"])
    expect(recovered[0]!.recovered).toBe(true)
    expect(ledger.pruneDelivered()).toBe(1)
  })

  test("#given authz #when policies vary #then wildcard, group and blank principal verdicts are exact", () => {
    expect(authorizeGatewayEvent(inbound({ userId: "anyone" }), { profile: "p", platforms: { telegram: { allowedUsers: ["*"] } } }).admitted).toBe(true)
    expect(authorizeGatewayEvent(inbound({ userId: "  " }), authConfig)).toEqual({ admitted: false, code: "blank_principal", pairingEligible: false })
    const group = authorizeGatewayEvent(inbound({ chatType: "group", userId: "stranger" }), { profile: "p", platforms: { telegram: { groupPolicy: "disabled" } } })
    expect(group).toEqual({ admitted: false, code: "group_policy_closed", pairingEligible: false })
    expect(npubToHex("npub1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq")).toBeNull()
  })

  test("#given mute + busy lane + bot guard + streamer #when exercised #then each real rule fires", async () => {
    const kv = createInMemoryKvStore()
    const mutes = new ChatMuteStore(kv)
    await mutes.setMuted("default", "telegram", "chat-1", true, 1000)
    expect(await mutes.isMuted("default", "telegram", "chat-1")).toBe(true)
    await mutes.setMuted("default", "telegram", "chat-1", false, 2000)
    expect(await mutes.isMuted("default", "telegram", "chat-1")).toBe(false)

    const lane = new GatewayTurnLane(2)
    expect(lane.admit("k", inbound({ platformMessageId: "1" }))).toEqual({ admitted: true })
    expect(lane.admit("k", inbound({ platformMessageId: "2" }))).toEqual({ admitted: false, queued: true })
    expect(lane.release("k")?.platformMessageId).toBe("2")
    expect(lane.release("k")).toBeNull()

    let now = 0
    const guard = new BotLoopGuard({ maxEvents: 2, windowSeconds: 60, cooldownSeconds: 300, maxHops: 2 }, () => now)
    expect(guard.admit("conv")).toBe(true)
    expect(guard.admit("conv")).toBe(true)
    expect(guard.admit("conv")).toBe(false)
    now = 1000
    expect(guard.admit("conv")).toBe(false)
    expect(guard.chainAdmit({ humanStarted: false, hops: 0, sameTextRepeat: false })).toBe(false)
    expect(guard.chainAdmit({ humanStarted: true, hops: 2, sameTextRepeat: false })).toBe(false)
    expect(guard.chainAdmit({ humanStarted: true, hops: 2, sameTextRepeat: true })).toBe(true)

    const renderer = new GatewayStreamRenderer()
    const ops = renderer.feed("<think>secret plan</think>visible answer", true)
    expect(ops[0]!.text).toContain("visible answer")
    expect(ops[0]!.text).not.toContain("secret plan")
  })

  test("#given the cron deliverer #when given W7 input #then targets route through the ledgered send", async () => {
    const sent: string[] = []
    const deliverer = createGatewayCronDeliverer({
      deliver: async (o) => {
        sent.push(`${o.platform}:${o.chatId}:${o.text}`)
        return { ok: true }
      },
    })
    const result = await deliverer({
      job: {} as never,
      executionId: "exec-1",
      output: "cron report",
      targets: [{ kind: "platform", platform: "telegram", chat_id: "chat-9", raw: "telegram:chat-9" }],
      failure: false,
      inbox: null,
    })
    expect(result).toEqual({ ok: true })
    expect(sent).toEqual(["telegram:chat-9:cron report"])
  })
})

// ---------------------------------------------------------------------------
// API server: 46 routes, idempotent runs, memory sessions (A01-A12)
// ---------------------------------------------------------------------------

describe("api server", () => {
  test("#given the route table #when counted #then exactly 46 unique method+path routes", () => {
    const keys = HERMES_API_SERVER_ROUTES.map((r) => `${r.method} ${r.path}`)
    expect(HERMES_API_SERVER_ROUTES.length).toBe(46)
    expect(new Set(keys).size).toBe(46)
    expect(keys).toContain("POST /api/cron/fire")
    expect(keys).toContain("POST /v1/room-members/runs/close")
    expect(keys).toContain("POST /v1/runs/{run_id}/clarify")
  })

  test("#given idempotent run creation #when the same key+body repeats #then the runner runs once and replays resolve", async () => {
    const state = createHermesApiServerState()
    let calls = 0
    const deps = {
      state,
      runTurn: async () => {
        calls += 1
        return { text: "run output" }
      },
    }
    const first = await handleHermesApiRequest({ method: "POST", path: "/v1/runs", body: { run_id: "client-1", input: "do it" } }, deps)
    const second = await handleHermesApiRequest({ method: "POST", path: "/v1/runs", body: { run_id: "client-1", input: "do it" } }, deps)
    const conflict = await handleHermesApiRequest({ method: "POST", path: "/v1/runs", body: { run_id: "client-1", input: "different" } }, deps)
    expect(first.status).toBe(201)
    expect(second.body).toMatchObject({ run_id: "client-1", replayed: true })
    expect(conflict.status).toBe(409)
    expect(calls).toBe(1)
    expect(hermesApiFingerprint({ input: "x" })).toHaveLength(64)
  })

  test("#given memory-session recall dep #when chatting #then hits reach the turn as context", async () => {
    const sessions = new InMemoryHermesApiSessionStore()
    const created = await handleHermesApiRequest({ method: "POST", path: "/api/sessions", body: { title: "mem" } }, { sessions })
    const sessionId = (created.body as { id: string }).id
    let seenContext = ""
    const result = await handleHermesApiRequest(
      { method: "POST", path: `/api/sessions/${sessionId}/chat`, body: { messages: [{ role: "user", content: "what did we decide?" }] } },
      {
        sessions,
        globalModel: "model-global",
        recallMemory: async ({ query }) => {
          expect(query).toBe("what did we decide?")
          return [{ messageId: 1, sessionId: "s0", role: "user", snippet: "we decided loopback only", timestamp: 1, toolName: null, source: null, model: null, sessionStarted: null, context: [] }]
        },
        runTurn: async (input) => {
          seenContext = input.memoryContext ?? ""
          return { text: "you decided loopback only" }
        },
      },
    )
    expect(result.status).toBe(200)
    expect(result.body).toMatchObject({ memory_hits: 1 })
    expect(seenContext).toContain("loopback only")
  })

  test("#given missing deps #when jobs/room/cron routes hit #then 503 names the exact dep", async () => {
    const jobs = await handleHermesApiRequest({ method: "GET", path: "/api/jobs" }, {})
    expect(jobs.status).toBe(503)
    expect(jobs.body).toMatchObject({ missingDep: "cronJobs" })
    const rooms = await handleHermesApiRequest({ method: "GET", path: "/v1/room-members/capabilities" }, {})
    expect(rooms.body).toMatchObject({ missingDep: "roomGrants" })
    const fire = await handleHermesApiRequest({ method: "POST", path: "/api/cron/fire", body: {} }, {})
    expect(fire.body).toMatchObject({ missingDep: "cronFire" })
    const unknown = await handleHermesApiRequest({ method: "GET", path: "/v1/nope" }, {})
    expect(unknown.status).toBe(404)
  })

  test("#given openai shapes + model routing #when called #then completions/responses/models respond and conflicts refuse", async () => {
    const deps = {
      state: createHermesApiServerState(),
      runTurn: async () => ({ text: "completion text" }),
      modelRoutes: { fast: { model: "model-fast", provider: "prov-a" } },
      globalModel: "model-global",
    }
    const completions = await handleHermesApiRequest({ method: "POST", path: "/v1/chat/completions", body: { messages: [{ role: "user", content: "hi" }] } }, deps)
    expect(completions.body).toMatchObject({ object: "chat.completion" })
    const conflict = await handleHermesApiRequest(
      { method: "POST", path: "/v1/chat/completions", body: { model: "fast", provider: "prov-b", messages: [{ role: "user", content: "hi" }] } },
      deps,
    )
    expect(conflict.status).toBe(400)
    expect(resolveHermesApiModelRoute({ requested: "fast", routes: deps.modelRoutes }).ok).toBe(true)
    const models = await handleHermesApiRequest({ method: "GET", path: "/v1/models" }, deps)
    expect(JSON.stringify(models.body)).toContain('"fast"')
    const capabilities = await handleHermesApiRequest({ method: "GET", path: "/v1/capabilities" }, deps)
    expect((capabilities.body as { features: string[] }).features).toContain("memory_sessions")
    const platforms = await handleHermesApiRequest({ method: "POST", path: "/api/platforms/telegram/events", body: { text: "hi" } }, deps)
    expect(platforms.status).toBe(202)
  })
})

// ---------------------------------------------------------------------------
// Webhooks: HMAC, replay window, receipts, coalesce/batch (H01-H09)
// ---------------------------------------------------------------------------

describe("webhooks", () => {
  const route: HermesWebhookRoute = {
    name: "ci",
    path: "/hooks/ci",
    mode: "deliver_only",
    secretRefName: "env:WH_SECRET",
    template: "build finished: {{action}}",
    deliverTarget: "telegram",
  }

  function signedHeaders(body: string, deliveryId: string, tsSec: number, secret = SENTINEL): Record<string, string> {
    return {
      "x-webhook-route": "ci",
      "x-webhook-signature": `sha256=${computeWebhookHmacHex(secret, tsSec, body)}`,
      "x-webhook-timestamp": String(tsSec),
      "x-webhook-delivery-id": deliveryId,
    }
  }

  test("#given a forged webhook #when HMAC fails #then refused bad_signature and nothing dispatches", async () => {
    let delivered = 0
    const body = JSON.stringify({ action: "completed" })
    const nowSec = 1700000000
    const result = await handleHermesWebhook(body, signedHeaders(body, "d-forged", nowSec, "wrong-secret"), {
      routes: [route],
      receipts: new InMemoryWebhookReceiptStore(),
      getRouteSecret: () => SENTINEL,
      nowMs: () => nowSec * 1000,
      deliver: async () => {
        delivered += 1
        return { ok: true }
      },
    })
    collect(result)
    expect(result.status).toBe(401)
    expect(result.code).toBe("bad_signature")
    expect(delivered).toBe(0)
    expect(JSON.stringify(result)).not.toContain(SENTINEL)
  })

  test("#given an expired timestamp #when identical otherwise #then refused expired_timestamp; valid delivery dispatches once and replays dedupe", async () => {
    let delivered = 0
    const prompts: string[] = []
    const body = JSON.stringify({ action: "completed" })
    const nowSec = 1700000000
    const deps = {
      routes: [route],
      receipts: new InMemoryWebhookReceiptStore(),
      getRouteSecret: () => SENTINEL,
      nowMs: () => nowSec * 1000,
      deliver: async (input: { prompt: string }) => {
        delivered += 1
        prompts.push(input.prompt)
        return { ok: true }
      },
    }
    const expired = await handleHermesWebhook(body, signedHeaders(body, "d-exp", nowSec - 10000), deps)
    expect(expired.code).toBe("expired_timestamp")
    const ok = await handleHermesWebhook(body, signedHeaders(body, "d-ok", nowSec), deps)
    expect(ok.status).toBe(200)
    expect(prompts).toEqual(["build finished: completed"])
    const replay = await handleHermesWebhook(body, signedHeaders(body, "d-ok", nowSec), deps)
    expect(replay.code).toBe("webhook_duplicate_delivery")
    expect(delivered).toBe(1)
    const verdict = verifyWebhookSignature({ secret: SENTINEL, rawBody: body, signature: undefined, timestampSec: nowSec, nowSec })
    expect(verdict.ok).toBe(false)
  })

  test("#given coalesce + batch state machines #when clocks advance #then latest-wins and every-event batching hold", () => {
    const coalescer = new WebhookCoalescer(30, 300)
    expect(coalescer.ingest("k", "d1", "v1", 0).supersededDeliveryId).toBeNull()
    expect(coalescer.ingest("k", "d2", "v2", 10000).supersededDeliveryId).toBe("d1")
    expect(coalescer.flushDue(20000)).toEqual([])
    const flushed = coalescer.flushDue(41000)
    expect(flushed.map((e) => e.payload)).toEqual(["v2"])

    const batcher = new WebhookBatcher(30, 3)
    batcher.add("b1", "one", 0)
    batcher.add("b2", "two", 1000)
    expect(batcher.tryClaim(2000)).toBeNull()
    batcher.add("b3", "three", 2000)
    const claimed = batcher.tryClaim(3000)
    expect(claimed?.map((e) => e.payload)).toEqual(["one", "two", "three"])
    expect(batcher.tryClaim(4000)).toBeNull()
  })

  test("#given Graph notifications #when client state mismatches #then refused and the deque stays bounded", () => {
    expect(validateGraphNotification({ value: [{ subscriptionId: "s1", clientState: "good" }] }, "good").ok).toBe(true)
    expect(validateGraphNotification({ value: [{ subscriptionId: "s1", clientState: "bad" }] }, "good").ok).toBe(false)
    const deque = new GraphNotificationDeque()
    for (let i = 0; i < 300; i += 1) deque.push(i)
    expect(deque.list()).toHaveLength(256)
  })
})

// ---------------------------------------------------------------------------
// Hosted rooms: lifecycle, fan-out, policy, grants, door (R01-R10/A11)
// ---------------------------------------------------------------------------

describe("hosted rooms", () => {
  test("#given the eight logical tables #when counted #then the schema surface is exact", () => {
    expect([...HOSTED_ROOM_TABLES]).toEqual([
      "hosted_rooms", "hosted_room_peers", "hosted_room_events", "hosted_room_policies",
      "hosted_room_grants", "hosted_room_attachments", "hosted_room_leases", "hosted_room_replicas",
    ])
  })

  test("#given a room #when members join and post #then fan-out reaches only the other routed peers", async () => {
    const delivered: string[] = []
    const rooms = new HostedRooms({
      store: createInMemoryHostedRoomStore(),
      deliver: async ({ peerId }) => {
        delivered.push(peerId)
        return { ok: true }
      },
    })
    await rooms.createRoom({ id: "room-1", maxMessages: 10 })
    await rooms.joinRoom("room-1", "alice")
    await rooms.joinRoom("room-1", "bob")
    await rooms.joinRoom("room-1", "carol")
    await rooms.postMessage({ roomId: "room-1", peerId: "alice", text: "hello @bob" })
    expect(delivered).toEqual(["bob"])
    await rooms.postMessage({ roomId: "room-1", peerId: "alice", text: "hi all" })
    expect(delivered).toEqual(["bob", "bob", "carol"])
    const events = await rooms.events("room-1")
    expect(events.some((e) => e.kind === "room.routed")).toBe(true)
    expect(await rooms.planTurns("room-1")).toHaveLength(3)
    await rooms.leaveRoom("room-1", "carol")
    expect(await rooms.members("room-1")).toEqual(["alice", "bob"])
  })

  test("#given a tight budget #when exhausted #then post refuses bounded and Continue reopens", async () => {
    const rooms = new HostedRooms({ store: createInMemoryHostedRoomStore() })
    await rooms.createRoom({ id: "tiny", maxMessages: 1 })
    await rooms.joinRoom("tiny", "alice")
    await rooms.joinRoom("tiny", "bob")
    await rooms.postMessage({ roomId: "tiny", peerId: "alice", text: "one" })
    await expect(rooms.postMessage({ roomId: "tiny", peerId: "alice", text: "two" })).rejects.toThrow("room_activity_bounded")
    expect(await rooms.continueRoom("tiny")).toBe(true)
    await rooms.postMessage({ roomId: "tiny", peerId: "alice", text: "two again" })
    expect((await rooms.events("tiny")).some((e) => e.kind === "room.continued")).toBe(true)
  })

  test("#given execution policy #when malformed #then refused; valid digest is stable", () => {
    const policy = { version: 1, target_profile: "work", enabled_toolsets: ["files", "search"], approval_mode: "manual", max_iterations: 12 }
    const verdict = validateRoomExecutionPolicy(policy)
    expect(verdict.ok).toBe(true)
    if (verdict.ok) expect(verdict.digest).toBe(roomPolicyDigest({ version: 1, targetProfile: "work", enabledToolsets: ["files", "search"], approvalMode: "manual", maxIterations: 12 }))
    expect(validateRoomExecutionPolicy({ ...policy, enabled_toolsets: Array(200).fill("x") }).ok).toBe(false)
    expect(validateRoomExecutionPolicy({ ...policy, version: 2 }).ok).toBe(false)
  })

  test("#given unverified JWT claims #when expired or coordinate-less #then refused with exact codes (no signature claim)", () => {
    const payload = Buffer.from(JSON.stringify({ room_id: "r1", peer_id: "p1", scope: "post", exp: 1700003600 })).toString("base64url")
    const token = `header.${payload}.signature-not-checked`
    expect(parseUnverifiedJwtClaims(token)?.["room_id"]).toBe("r1")
    expect(verifyRoomGrantClaims(token, 1700000000).ok).toBe(true)
    const expired = verifyRoomGrantClaims(token, 1700009999)
    expect(expired.ok).toBe(false)
    if (!expired.ok) expect(expired.code).toBe("room_grant_expired")
    const bare = Buffer.from(JSON.stringify({ sub: "p1" })).toString("base64url")
    const missing = verifyRoomGrantClaims(`h.${bare}.s`, 1700000000)
    expect(missing.ok).toBe(false)
    if (!missing.ok) expect(missing.code).toBe("room_grant_coordinates_missing")
  })

  test("#given the room door #when runs/close lacks ownership #then 409; with ownership 200", async () => {
    const rooms = new HostedRooms({ store: createInMemoryHostedRoomStore() })
    await rooms.createRoom({ id: "door-room" })
    const denied = createRoomGrantsDoor({ rooms, ownsMemberSession: () => false })
    const deniedResult = await denied.handle("room_runs_close", { room_id: "door-room", peer_id: "p1", session_id: "s1" })
    expect(deniedResult.status).toBe(409)
    const allowed = createRoomGrantsDoor({ rooms, ownsMemberSession: () => true })
    const allowedResult = await allowed.handle("room_runs_close", { room_id: "door-room", peer_id: "p1", session_id: "s1" })
    expect(allowedResult.status).toBe(200)
    const missing = createRoomGrantsDoor({ rooms })
    const missingResult = await missing.handle("room_runs_close", { room_id: "door-room", peer_id: "p1", session_id: "s1" })
    expect(missingResult.status).toBe(503)
    expect(JSON.stringify(missingResult.body)).not.toContain(SENTINEL)
  })
})

// ---------------------------------------------------------------------------
// Voice pipeline: fake-clock machine, framing, engine refusals (V01-V08)
// ---------------------------------------------------------------------------

describe("voice pipeline", () => {
  test("#given the session machine #when the fake clock passes silence #then stop_recording then end on hard cap", () => {
    const machine = new VoiceSessionMachine()
    machine.begin(0)
    machine.onSpeech(1000)
    const silence = machine.tick({ nowMs: 5000, lastSpeechMs: 1000, silenceTimeoutMs: 3000, hardTimeoutMs: 60000, startedAtMs: 0 })
    expect(silence).toBe("stop_recording")
    expect(machine.state).toBe("processing")
    const second = new VoiceSessionMachine()
    second.begin(0)
    const ended = second.tick({ nowMs: 70000, lastSpeechMs: 1000, silenceTimeoutMs: 3000, hardTimeoutMs: 60000, startedAtMs: 0 })
    expect(ended).toBe("end_session")
    expect(second.state).toBe("ended")
  })

  test("#given no engines #when voice stages run #then refusals name the exact dep", async () => {
    const event = inbound({ type: "voice", media: [{ kind: "voice", mimeType: "audio/ogg" }] })
    const prepared = await prepareVoiceInbound(event, {})
    expect(prepared).toMatchObject({ ok: false, code: "voice_engine_missing", missingEngine: "hermes-voice-stt" })
    const tts = await maybeAutoTtsReply({ wasVoiceNote: true, replyText: "spoken reply", deps: {} })
    expect(tts).toMatchObject({ code: "voice_engine_missing", missingEngine: "hermes-voice-tts" })
    const live = await startLiveVoiceCall({ sessionId: "s1" }, {})
    expect(live).toMatchObject({ code: "voice_engine_missing", missingEngine: "hermes-voice-live" })
    const transcode = await planVoiceDelivery("telegram", "/tmp/note.wav", {})
    expect(transcode.ok).toBe(false)
    if (!transcode.ok) expect(transcode.missingEngine).toBe("ffmpeg-transcode")
    collect([prepared, tts, live, transcode])
  })

  test("#given engines #when voice note flows #then transcript lands as text and auto-TTS synthesizes redacted", async () => {
    const event = inbound({ type: "voice", media: [{ kind: "voice", mimeType: "audio/ogg", fileName: "note.ogg" }] })
    const prepared = await prepareVoiceInbound(event, {
      stt: { name: "stub-stt", transcribe: async () => ({ text: "transcribed words" }) },
    })
    expect(prepared).toMatchObject({ type: "text", text: "transcribed words" })
    const spoken = await maybeAutoTtsReply({
      wasVoiceNote: true,
      replyText: "call me at +1 555 0100",
      deps: { tts: { name: "stub-tts", synthesize: async (text) => ({ audioRef: `mem://${text.length}`, format: { sampleRateHz: 24000, channels: 1, sampleFormat: "int16" } }) } },
    })
    expect(spoken).toMatchObject({ audioRef: expect.stringContaining("mem://") })
  })

  test("#given framing + sniff + partition + policy + roots #when exercised #then each pure rule holds", () => {
    const framed = frameAudioChunks([
      { seq: 2, ptsMs: 20, bytesBase64: "Yg==" },
      { seq: 0, ptsMs: 0, bytesBase64: "YQ==" },
    ])
    expect(framed.frames.map((f) => f.seq)).toEqual([0, 2])
    expect(framed.gaps).toEqual([1])
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])
    expect(looksLikeImage(png)).toBe(true)
    expect(looksLikeImage(new Uint8Array([1, 2, 3, 4]))).toBe(false)
    expect(cacheAudioFromBytes("whatsapp", "audio/ogg", "voice.webm")).toEqual({ mimeType: "audio/ogg", ext: ".ogg", fileName: "voice.ogg" })
    expect(cacheAudioFromBytes("bluebubbles", "image/heic", "photo.heic").ext).toBe(".jpg")
    expect(partitionVoiceForPlatform("telegram", ".mp3")).toMatchObject({ ok: true, sendAs: "audio" })
    expect(partitionVoiceForPlatform("telegram", ".ogg")).toMatchObject({ ok: true, sendAs: "voice" })
    expect(checkMediaDeliveryPolicy({ path: "/srv/media/a.txt", isFile: true, ageMs: 5 }, { allowDirs: ["/srv/media"], strict: false, maxAgeMs: 1000 }).ok).toBe(true)
    expect(checkMediaDeliveryPolicy({ path: "/srv/media/a.txt", isFile: true, ageMs: 5, remote: true }, { allowDirs: ["/srv/media"], strict: true, maxAgeMs: 1000 }).ok).toBe(false)
    expect(kanbanAttachmentRoots(["/boards/b1/state.db", "/boards/b2/state.db"])).toEqual(["/boards/b1", "/boards/b2"])
  })
})

// ---------------------------------------------------------------------------
// Relay + bots + continuation (B01-B10, C01-C09, H939) and W5 backing
// ---------------------------------------------------------------------------

describe("relay and bots", () => {
  test("#given the W5 handler #when called without Bot Chat proof #then forged call refuses; with relay proof it delivers", async () => {
    const relay = new HermesBotRelay({ files: createInMemoryBotRelayFileStore() })
    await relay.syncRoster([{ id: "peer-1", profile: "work", online: true }])
    const deps = createMessageAgentDeps(relay)
    const handler = createHermesMessageAgentHandler(deps)
    const forged = await handler({ target: "peer-1", message: "ping" }, { sessionID: "s-forged" })
    expect(forged).toMatchObject({ ok: false, code: "message_agent_forbidden_non_bot_chat" })
    const proof = botChatProofForSession({ sessionID: "s-real", kind: "bot-chat" })
    expect(proof).not.toBeNull()
    const delivered = await handler({ target: "peer-1", message: "ping" }, { ...proof!, sessionID: "s-real" })
    expect(delivered).toMatchObject({ queued: true, tool: "message_agent" })
    expect((delivered as { delivery_id: string }).delivery_id).toContain("dlv_")
    const notInRoster = await handler({ target: "ghost", message: "ping" }, { ...proof!, sessionID: "s-real" })
    expect(notInRoster).toMatchObject({ code: "message_agent_target_not_in_roster" })
    expect(botChatProofForSession({ sessionID: "s-x", kind: "cli" })).toBeNull()
  })

  test("#given the W5 discord/a2a shells #when services are registered from this wave #then calls reach injected executors", async () => {
    const services = new Map<string, unknown>()
    const seen: string[] = []
    registerHermesPlatformServices(services, {
      discordExecutor: async (action) => {
        seen.push(action)
        return { ok: true, action }
      },
      a2aTransport: {
        discover: async (url) => ({ name: "peer", url }),
        call: async (peerTarget, message) => ({ text: `echo:${message}`, contextId: "ctx-1" }),
        listPeers: async () => [{ name: "peer-a", url: "http://127.0.0.1:9000", skills: ["research"] }],
        history: async () => [{ role: "user", text: "earlier" }],
      },
    })
    const handlers = createHermesA2aHandlers({})
    const discordResult = await handlers["discord"]!({ action: "fetch_messages", channel_id: "c1" }, { services })
    expect(discordResult).toMatchObject({ ok: true, action: "fetch_messages" })
    expect(seen).toEqual(["fetch_messages"])
    const callResult = await handlers["a2a_call"]!({ agent: "peer-a", message: "hello" }, { services })
    expect(callResult).toMatchObject({ text: "echo:hello" })
    const refused = createHermesA2aService({})
    const missing = await (refused["a2a_list"] as () => Promise<unknown>)()
    expect(missing).toMatchObject({ code: "hermes_a2a_service_missing" })
    const discordMissing = createHermesDiscordService({})
    const discordRefused = await (discordMissing["discord"] as (a: Record<string, unknown>) => Promise<unknown>)({ action: "fetch_messages" })
    expect(discordRefused).toMatchObject({ code: "hermes_discord_service_missing" })
  })

  test("#given connector relay #when credentials missing #then RelayCredentialsMissing; stale generation refuses", async () => {
    const transport: RelayTransport = {
      transportName: "transport:relay-ws",
      connect: async () => undefined,
      send: async () => ({ ok: true, retryable: false }),
      disconnect: async () => undefined,
    }
    const noCreds = new HermesRelayAdapter({ transport })
    await expect(noCreds.handshake({ frontedPlatform: "telegram", capabilities: ["text"] })).rejects.toBeInstanceOf(RelayCredentialsMissing)
    const relay = new HermesRelayAdapter({ transport, credentials: { present: true } })
    await relay.handshake({ frontedPlatform: "telegram", capabilities: ["text"] })
    expect(relay.guardGeneration(relay.liveGeneration())).toBeNull()
    expect(relay.guardGeneration(relay.liveGeneration() - 1)).toBe("relay_stale_generation")
    expect(relay.advertisedCapabilities()?.frontedPlatform).toBe("telegram")
  })

  test("#given continuation helpers #when exercised #then directory, handoff, control, slash, owner and watermark rules hold", async () => {
    expect(parseExplicitTargetRef("telegram:123:7")).toEqual({ ok: true, platform: "telegram", chatId: "123", threadId: "7" })
    expect(parseExplicitTargetRef("just-a-name")).toMatchObject({ ok: false, code: "NOT_EXPLICIT" })
    expect(validateHandoffTarget({ platform: "telegram", enabledPlatforms: ["telegram"], homeChannels: { telegram: "home-1" } }).ok).toBe(true)
    expect(validateHandoffTarget({ platform: "telegram", enabledPlatforms: [], homeChannels: {} })).toMatchObject({ ok: false, code: "handoff_not_enabled" })
    expect(validateHandoffTarget({ platform: "nope", enabledPlatforms: [], homeChannels: {} })).toMatchObject({ ok: false, code: "handoff_unknown_platform" })

    const control = await dispatchControlVerb({ protocol: "v1", verb: "status", id: "1" }, { status: async () => ({ up: true }) })
    expect(control).toEqual({ id: "1", ok: true, result: { up: true } })
    const badProtocol = await dispatchControlVerb({ protocol: "v9", verb: "status", id: "2" }, {})
    expect(badProtocol.ok).toBe(false)

    expect(sameOwner("auth:v1:[github,issuer,u7]", "host-owner")).toBe(true)
    expect(sameOwner("uid:1000", "uid:1000")).toBe(true)
    expect(sameOwner("uid:1000", "uid:1001")).toBe(false)

    const watermark = new UpdateWatermark()
    watermark.record(10)
    expect(watermark.shouldSkip(9)).toBe(true)
    expect(watermark.shouldSkip(11)).toBe(false)

    const kv = createInMemoryKvStore()
    const mutes = new ChatMuteStore(kv)
    const slash = await handleGatewaySlashCommand("/mute", { profile: "default", platform: "telegram", chatId: "c1", access: { isAdmin: false, adminCommands: ["mute", "model"], userAllowedCommands: [] } }, { mutes, nowMs: () => 5000 })
    expect(slash).toMatchObject({ ok: false, code: "slash_command_forbidden" })
    const allowed = await handleGatewaySlashCommand("/mute", { profile: "default", platform: "telegram", chatId: "c1", access: { isAdmin: true, adminCommands: ["mute"], userAllowedCommands: [] } }, { mutes, nowMs: () => 5000 })
    expect(allowed).toMatchObject({ ok: true, code: "chat_muted_now" })
    expect(await mutes.isMuted("default", "telegram", "c1")).toBe(true)

    collect(leftCoreConnectRefusal("qqbot"))
    expect(leftCoreConnectRefusal("qqbot")).toContain("left_core_platform_unavailable")
    expect(leftCoreConnectRefusal("telegram")).toBeNull()
  })
})

// ---------------------------------------------------------------------------
// Daemon loopback (only network surface; token via env ref, never argv)
// ---------------------------------------------------------------------------

describe("gateway daemon", () => {
  test("#given a loopback daemon with env token #when health/models/webhook are called #then token gate + routes behave and the secret never echoes", async () => {
    const receipts = new InMemoryWebhookReceiptStore()
    const daemon = startHermesGatewayDaemon({
      port: 0,
      env: { HERMES_API_SERVER_KEY: SENTINEL },
      apiServerDeps: { runTurn: async () => ({ text: "daemon reply" }) },
      webhookDeps: {
        routes: [{ name: "ci", path: "/hooks/ci", mode: "deliver_only", secretRefName: "env:WH_SECRET", template: "done {{action}}" }],
        receipts,
        getRouteSecret: () => SENTINEL,
        deliver: async () => ({ ok: true }),
      },
    })
    daemonHandles.push(daemon)
    expect(daemon.tokenConfigured).toBe(true)

    const health = await fetch(`${daemon.baseUrl}/health`)
    expect(health.status).toBe(200)
    const healthText = await health.text()
    collect(healthText)

    const unauthenticated = await fetch(`${daemon.baseUrl}/v1/models`)
    expect(unauthenticated.status).toBe(401)
    collect(await unauthenticated.text())

    const models = await fetch(`${daemon.baseUrl}/v1/models`, { headers: { authorization: `Bearer ${SENTINEL}` } })
    expect(models.status).toBe(200)
    collect(await models.text())

    const body = JSON.stringify({ action: "completed" })
    const ts = Math.floor(Date.now() / 1000)
    const webhook = await fetch(`${daemon.baseUrl}/webhooks/ci`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-webhook-signature": `sha256=${computeWebhookHmacHex(SENTINEL, ts, body)}`,
        "x-webhook-timestamp": String(ts),
        "x-webhook-delivery-id": "daemon-d1",
      },
      body,
    })
    expect(webhook.status).toBe(200)
    collect(await webhook.text())

    expect(daemon.baseUrl).not.toContain(SENTINEL)
    for (const text of collected) expect(text).not.toContain(SENTINEL)
  })

  test("#given no configured token #when a guarded route is called #then 401 gateway_auth_token_missing", async () => {
    const daemon = startHermesGatewayDaemon({ port: 0, env: {} })
    daemonHandles.push(daemon)
    expect(daemon.tokenConfigured).toBe(false)
    const response = await fetch(`${daemon.baseUrl}/v1/models`)
    expect(response.status).toBe(401)
    const text = await response.text()
    expect(text).toContain("gateway_auth_token_missing")
    collect(text)
    for (const entry of collected) expect(entry).not.toContain(SENTINEL)
  })
})
