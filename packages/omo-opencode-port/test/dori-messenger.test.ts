// given / when / then
// DORI-COMPAT-PLAN 3.5 W4a / 6 R4 / 7 W4a exit: messenger handler discipline.
// Fake transports and fake fetch capture calls (including the token, inside
// the fake only); tool results must never carry the token value or echo text.
// Ports under test: MessengerTransportPort { send({platform, op, channel,
// text?, threadRef?, filePath?, token}) -> {ok, messageId?, error?} } and
// SttRunnerPort function ({argv, filePath, language?}) -> {stdout}.

import { afterEach, describe, expect, test } from "bun:test"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { ToolContext, V1ToolDefinition } from "../src/kernel/host-types.ts"
import type { FeatureContext, PromptGatePort } from "../src/kernel/micro-feature.ts"
import {
  createDoriMessengerFeature,
  MESSENGER_OPS_PER_PLATFORM,
  MESSENGER_PLATFORMS,
  MESSENGER_TOOL_NAMES,
  THREAD_LEDGER_SERVICE_KEY,
  type DoriMessengerConfig,
  type DoriMessengerFeatureDeps,
  type DoriMessengerPlatformConfig,
  type DoriMessengerService,
  type MessengerPlatform,
  type MessengerTransport,
  type MessengerTransportSendInput,
  type SttRunInput,
} from "../src/features/dori-messenger.ts"

const SENTINEL = "SENTINEL-SECRET-VALUE-7f3a9c51-do-not-echo"
const TEXT_SENTINEL = "TEXT-SENTINEL-BODY-9d2e"
const NOW = 1_700_000_000_000
const toolCtx: ToolContext = { sessionID: "ses-test", ask: async () => undefined, abort: () => {} }

const tempRoots: string[] = []
afterEach(() => {
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempRoots.push(dir)
  return dir
}

function baseConfig(): DoriMessengerConfig {
  return {
    platforms: {
      telegram: { tokenRef: "env:TELEGRAM_BOT_TOKEN", ownerIds: ["111"], channels: ["chan-1", "-100123"] },
      slack: { tokenRef: "env:SLACK_BOT_TOKEN", channels: ["C123456"] },
      discord: { tokenRef: "env:DISCORD_BOT_TOKEN", channels: ["987654321"] },
    },
  }
}

function setPlatform(config: DoriMessengerConfig, platform: MessengerPlatform, value: DoriMessengerPlatformConfig): void {
  config.platforms = { ...(config.platforms ?? {}), [platform]: value }
}

function baseEnv(): NodeJS.ProcessEnv {
  return {
    TELEGRAM_BOT_TOKEN: SENTINEL,
    SLACK_BOT_TOKEN: SENTINEL,
    DISCORD_BOT_TOKEN: SENTINEL,
  }
}

interface RecordedSend extends MessengerTransportSendInput {}

interface Harness {
  tools: Record<string, V1ToolDefinition>
  sends: RecordedSend[]
  dataDir: string
  ledgerPath: string
  ctx: FeatureContext
  feature: ReturnType<typeof createDoriMessengerFeature>
}

interface HarnessOptions {
  config?: DoriMessengerConfig
  env?: NodeJS.ProcessEnv
  deps?: DoriMessengerFeatureDeps
  transport?: MessengerTransport
  transportResult?: { ok: boolean; messageId?: string; error?: string }
  transportThrows?: boolean
}

async function makeHarness(opts: HarnessOptions = {}): Promise<Harness> {
  const dataDir = makeTempDir("dori-messenger-")
  const sends: RecordedSend[] = []
  const transport: MessengerTransport =
    opts.transport ??
    (async (input: MessengerTransportSendInput) => {
      sends.push({ ...input })
      if (opts.transportThrows === true) throw new Error(`transport exploded with ${input.token}`)
      return opts.transportResult ?? { ok: true, messageId: "msg-1" }
    })
  const feature = createDoriMessengerFeature({
    transports: { telegram: transport, slack: transport, discord: transport },
    env: opts.env ?? baseEnv(),
    now: () => NOW,
    ...(opts.deps ?? {}),
  })
  const injector: PromptGatePort = {
    inject: async () => ({ status: "dispatched" }),
    isActive: async () => false,
  }
  const ctx: FeatureContext = {
    log: () => {},
    location: { directory: dataDir, worktree: dataDir },
    options: {},
    config: (opts.config ?? baseConfig()) as unknown as Record<string, unknown>,
    client: { session: { prompt: async () => null, promptAsync: async () => null, messages: async () => [], abort: async () => null } },
    storage: { get: async () => undefined, set: async () => {}, delete: async () => {} },
    paths: { agentDir: dataDir, dataDir, projectDir: dataDir },
    injector,
    services: new Map<string, unknown>(),
    deferStartupWork: () => {},
  }
  const registration = await feature.init(ctx)
  const tools = (registration.tools ?? {}) as Record<string, V1ToolDefinition>
  return {
    tools,
    sends,
    dataDir,
    ledgerPath: join(dataDir, "dori", "messenger", "thread-ledger.json"),
    ctx,
    feature,
  }
}

async function call(tools: Record<string, V1ToolDefinition>, name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const tool = tools[name]
  if (tool === undefined) throw new Error(`tool ${name} not registered`)
  const raw: unknown = await tool.execute(args, toolCtx)
  if (raw === null || typeof raw !== "object") throw new Error(`tool ${name} returned a non-object`)
  return raw as Record<string, unknown>
}

function writeTempFile(dir: string, name: string, content: string, mode?: number): string {
  const path = join(dir, name)
  writeFileSync(path, content, { encoding: "utf8", ...(mode !== undefined ? { mode } : {}) })
  if (mode !== undefined) chmodSync(path, mode)
  return path
}

describe("dori-messenger registration", () => {
  test("#given the factory #when inspected #then name, provides, requires, and claims match the plan row", async () => {
    // given
    const harness = await makeHarness()

    // when
    const feature = harness.feature

    // then
    expect(feature.name).toBe("dori-messenger")
    expect(feature.provides).toEqual(["messenger", "thread-ledger"])
    expect(feature.requires).toEqual(["lane-registry"])
    expect(feature.claims?.tools).toEqual([...MESSENGER_TOOL_NAMES])
    expect(Object.keys(harness.tools).sort()).toEqual([...MESSENGER_TOOL_NAMES].sort())
    expect(MESSENGER_OPS_PER_PLATFORM.telegram).not.toContain("presence")
    expect(MESSENGER_OPS_PER_PLATFORM.slack).toContain("presence")
    expect(MESSENGER_OPS_PER_PLATFORM.discord).toContain("presence")
  })

  test("#given init #when services are read #then messenger and thread-ledger services are registered pointing at the ledger", async () => {
    // given
    const harness = await makeHarness()

    // when
    const service = harness.ctx.services.get(THREAD_LEDGER_SERVICE_KEY) as DoriMessengerService | undefined

    // then
    expect(service?.ledgerPath).toBe(harness.ledgerPath)
    expect(service?.readLedger()).toEqual([])
  })
})

describe("messenger_send validation refusals", () => {
  test("#given an invalid platform #when messenger_send runs #then it refuses listing the valid platforms", async () => {
    // given
    const harness = await makeHarness()

    // when
    const result = await call(harness.tools, "messenger_send", { platform: "signal", op: "post", channel: "chan-1", text: "hi" })

    // then
    expect(result["ok"]).toBe(false)
    expect(result["code"]).toBe("invalid_platform")
    expect(result["validPlatforms"]).toEqual([...MESSENGER_PLATFORMS])
    expect(String(result["error"])).toContain("telegram")
    expect(harness.sends).toEqual([])
  })

  test("#given an unknown op #when messenger_send runs #then it refuses naming the valid ops for the platform", async () => {
    // given
    const harness = await makeHarness()

    // when
    const result = await call(harness.tools, "messenger_send", { platform: "telegram", op: "bogus", channel: "chan-1", text: "hi" })

    // then
    expect(result["ok"]).toBe(false)
    expect(result["code"]).toBe("invalid_op")
    expect(result["validOps"]).toEqual([...MESSENGER_OPS_PER_PLATFORM.telegram])
    expect(String(result["error"])).toContain("post")
    expect(harness.sends).toEqual([])
  })

  test("#given a known op that the platform does not support #when messenger_send runs #then it refuses naming valid ops", async () => {
    // given
    const harness = await makeHarness()

    // when
    const result = await call(harness.tools, "messenger_send", { platform: "telegram", op: "presence", channel: "chan-1" })

    // then
    expect(result["ok"]).toBe(false)
    expect(result["code"]).toBe("invalid_op")
    expect(result["validOps"]).toEqual([...MESSENGER_OPS_PER_PLATFORM.telegram])
    expect(harness.sends).toEqual([])
  })

  test("#given an unknown channel #when messenger_send runs #then it refuses unknown_channel listing known channels", async () => {
    // given
    const harness = await makeHarness()

    // when
    const result = await call(harness.tools, "messenger_send", { platform: "telegram", op: "post", channel: "chan-unknown", text: "hi" })

    // then
    expect(result["ok"]).toBe(false)
    expect(result["code"]).toBe("unknown_channel")
    expect(result["knownChannels"]).toEqual(["chan-1", "-100123"])
    expect(harness.sends).toEqual([])
  })

  test("#given text with a dollar-paren shell substitution #when messenger_send runs #then it refuses shell_substitution_refused without echoing text", async () => {
    // given
    const harness = await makeHarness()

    // when
    const result = await call(harness.tools, "messenger_send", {
      platform: "telegram",
      op: "post",
      channel: "chan-1",
      text: `run $(cat ${TEXT_SENTINEL}) now`,
    })

    // then
    expect(result["ok"]).toBe(false)
    expect(result["code"]).toBe("shell_substitution_refused")
    expect(JSON.stringify(result)).not.toContain(TEXT_SENTINEL)
    expect(harness.sends).toEqual([])
  })

  test("#given text with a dollar-paren shell substitution and an unknown channel #when messenger_send runs #then it refuses shell_substitution_refused before unknown_channel", async () => {
    // given
    const harness = await makeHarness()

    // when
    const result = await call(harness.tools, "messenger_send", {
      platform: "telegram",
      op: "post",
      channel: "chan-unknown",
      text: `run $(cat ${TEXT_SENTINEL}) now`,
    })

    // then
    expect(result["ok"]).toBe(false)
    expect(result["code"]).toBe("shell_substitution_refused")
    expect(JSON.stringify(result)).not.toContain(TEXT_SENTINEL)
    expect(harness.sends).toEqual([])
  })

  test("#given text with a disallowed control character #when messenger_send runs #then it refuses control_characters_refused", async () => {
    // given
    const harness = await makeHarness()

    // when
    const result = await call(harness.tools, "messenger_send", { platform: "telegram", op: "post", channel: "chan-1", text: "bad\u0001text" })

    // then
    expect(result["ok"]).toBe(false)
    expect(result["code"]).toBe("control_characters_refused")
    expect(harness.sends).toEqual([])
  })

  test("#given text with a disallowed control character and an unknown channel #when messenger_send runs #then it refuses control_characters_refused before unknown_channel", async () => {
    // given
    const harness = await makeHarness()

    // when
    const result = await call(harness.tools, "messenger_send", { platform: "telegram", op: "post", channel: "chan-unknown", text: "bad\u0001text" })

    // then
    expect(result["ok"]).toBe(false)
    expect(result["code"]).toBe("control_characters_refused")
    expect(harness.sends).toEqual([])
  })

  test("#given post without text #when messenger_send runs #then it refuses text_required", async () => {
    // given
    const harness = await makeHarness()

    // when
    const result = await call(harness.tools, "messenger_send", { platform: "telegram", op: "post", channel: "chan-1" })

    // then
    expect(result["ok"]).toBe(false)
    expect(result["code"]).toBe("text_required")
    expect(harness.sends).toEqual([])
  })
})

describe("messenger_send token and transport boundaries", () => {
  test("#given no transport for the platform #when messenger_send runs #then it refuses transport_not_configured naming the platform", async () => {
    // given
    const harness = await makeHarness({ deps: { transports: {} } })

    // when
    const result = await call(harness.tools, "messenger_send", { platform: "telegram", op: "post", channel: "chan-1", text: "hi" })

    // then
    expect(result["ok"]).toBe(false)
    expect(result["code"]).toBe("transport_not_configured")
    expect(String(result["error"])).toContain("telegram")
    expect(JSON.stringify(result)).not.toContain(SENTINEL)
  })

  test("#given no token ref configured #when messenger_send runs #then it refuses naming the config field and never leaks the env value", async () => {
    // given
    const config = baseConfig()
    setPlatform(config, "telegram", { channels: ["chan-1"] })
    const harness = await makeHarness({ config })

    // when
    const result = await call(harness.tools, "messenger_send", { platform: "telegram", op: "post", channel: "chan-1", text: "hi" })

    // then
    expect(result["ok"]).toBe(false)
    expect(result["code"]).toBe("token_ref_not_configured")
    expect(result["configField"]).toBe("platforms.telegram.tokenRef")
    expect(JSON.stringify(result)).not.toContain(SENTINEL)
    expect(harness.sends).toEqual([])
  })

  test("#given a token ref whose env var is missing #when messenger_send runs #then it refuses with the loader code and no value", async () => {
    // given
    const config = baseConfig()
    setPlatform(config, "telegram", { tokenRef: "env:MISSING_TELEGRAM_TOKEN", channels: ["chan-1"] })
    const harness = await makeHarness({ config })

    // when
    const result = await call(harness.tools, "messenger_send", { platform: "telegram", op: "post", channel: "chan-1", text: "hi" })

    // then
    expect(result["ok"]).toBe(false)
    expect(result["code"]).toBe("token_env_not_found")
    expect(String(result["hint"])).toContain("MISSING_TELEGRAM_TOKEN")
    expect(JSON.stringify(result)).not.toContain(SENTINEL)
    expect(harness.sends).toEqual([])
  })

  test("#given a fake transport #when a happy post runs #then the transport receives the token internally but the result carries neither token nor text", async () => {
    // given
    const harness = await makeHarness()

    // when
    const result = await call(harness.tools, "messenger_send", {
      platform: "telegram",
      op: "post",
      channel: "chan-1",
      text: `${TEXT_SENTINEL} hello bridge`,
    })

    // then
    expect(result["ok"]).toBe(true)
    expect(result["messageId"]).toBe("msg-1")
    expect(result["ledgerWritten"]).toBe(true)
    expect(harness.sends).toHaveLength(1)
    expect(harness.sends[0]?.token).toBe(SENTINEL)
    expect(harness.sends[0]?.text).toContain(TEXT_SENTINEL)
    expect(JSON.stringify(result)).not.toContain(SENTINEL)
    expect(JSON.stringify(result)).not.toContain(TEXT_SENTINEL)
  })

  test("#given text with newlines and tabs #when messenger_send runs #then it is allowed through", async () => {
    // given
    const harness = await makeHarness()

    // when
    const result = await call(harness.tools, "messenger_send", {
      platform: "slack",
      op: "post",
      channel: "C123456",
      text: "line one\nline two\tends",
    })

    // then
    expect(result["ok"]).toBe(true)
    expect(harness.sends[0]?.text).toBe("line one\nline two\tends")
    expect(JSON.stringify(result)).not.toContain("line one")
  })

  test("#given a transport that throws with the token in its message #when messenger_send runs #then it reports outcome_unknown with the token scrubbed", async () => {
    // given
    const harness = await makeHarness({ transportThrows: true })

    // when
    const result = await call(harness.tools, "messenger_send", { platform: "telegram", op: "post", channel: "chan-1", text: "hi" })

    // then
    expect(result["ok"]).toBe(false)
    expect(result["kind"]).toBe("outcome_unknown")
    expect(result["code"]).toBe("transport_send_failed")
    expect(JSON.stringify(result)).not.toContain(SENTINEL)
  })

  test("#given upload with a missing file #when messenger_send runs #then it refuses before any token load or transport call", async () => {
    // given
    const harness = await makeHarness()
    const missing = join(harness.dataDir, "nope.bin")

    // when
    const result = await call(harness.tools, "messenger_send", {
      platform: "discord",
      op: "upload",
      channel: "987654321",
      filePath: missing,
    })

    // then
    expect(result["ok"]).toBe(false)
    expect(result["code"]).toBe("file_not_found")
    expect(harness.sends).toEqual([])
  })

  test("#given upload with a real file #when messenger_send runs #then the transport receives the file path inside the port only", async () => {
    // given
    const harness = await makeHarness()
    const filePath = writeTempFile(harness.dataDir, "report.txt", "file-body")

    // when
    const result = await call(harness.tools, "messenger_send", {
      platform: "discord",
      op: "upload",
      channel: "987654321",
      filePath,
      text: "see attached",
    })

    // then
    expect(result["ok"]).toBe(true)
    expect(harness.sends[0]?.filePath).toBe(filePath)
    expect(JSON.stringify(result)).not.toContain(SENTINEL)
    expect(JSON.stringify(result)).not.toContain("file-body")
  })
})

describe("thread ledger", () => {
  test("#given two happy sends #when the ledger file is read #then both entries round-trip without text or token", async () => {
    // given
    const harness = await makeHarness()

    // when
    await call(harness.tools, "messenger_send", { platform: "telegram", op: "post", channel: "chan-1", text: `${TEXT_SENTINEL} one` })
    await call(harness.tools, "messenger_send", { platform: "slack", op: "post", channel: "C123456", text: "two" })

    // then
    const raw = readFileSync(harness.ledgerPath, "utf8")
    const entries = JSON.parse(raw) as Array<Record<string, unknown>>
    expect(entries).toHaveLength(2)
    expect(entries[0]).toEqual({
      platform: "telegram",
      channel: "chan-1",
      op: "post",
      at: new Date(NOW).toISOString(),
      messageId: "msg-1",
    })
    expect(raw).not.toContain(SENTINEL)
    expect(raw).not.toContain(TEXT_SENTINEL)
  })

  test("#given a channel known only from the ledger #when messenger_send runs #then the send is allowed", async () => {
    // given
    const harness = await makeHarness()
    mkdirSync(join(harness.dataDir, "dori", "messenger"), { recursive: true })
    writeFileSync(
      harness.ledgerPath,
      `${JSON.stringify([{ platform: "telegram", channel: "ledger-chan", op: "post", at: new Date(NOW).toISOString(), messageId: "m0" }])}\n`,
      "utf8",
    )

    // when
    const result = await call(harness.tools, "messenger_send", { platform: "telegram", op: "post", channel: "ledger-chan", text: "hi again" })

    // then
    expect(result["ok"]).toBe(true)
    expect(harness.sends[0]?.channel).toBe("ledger-chan")
  })
})

describe("messenger_status", () => {
  test("#given a 0600 token file with a sentinel value #when messenger_status runs #then configured is true and the value is absent", async () => {
    // given
    const dir = makeTempDir("dori-messenger-status-")
    const tokenPath = writeTempFile(dir, "telegram.token", SENTINEL, 0o600)
    const config = baseConfig()
    setPlatform(config, "telegram", { tokenRef: `file:${tokenPath}`, ownerIds: ["111", "222"], channels: ["chan-1"] })
    const harness = await makeHarness({ config, env: {} })

    // when
    const result = await call(harness.tools, "messenger_status", { platform: "telegram" })

    // then
    expect(result["ok"]).toBe(true)
    const platforms = result["platforms"] as Record<string, Record<string, unknown>>
    expect(platforms["telegram"]?.["configured"]).toBe(true)
    expect(platforms["telegram"]?.["tokenRefKind"]).toBe("file")
    expect(platforms["telegram"]?.["transportPresent"]).toBe(true)
    expect(platforms["telegram"]?.["channels"]).toEqual(["chan-1"])
    expect(platforms["telegram"]?.["ownerIdCount"]).toBe(2)
    expect(JSON.stringify(result)).not.toContain(SENTINEL)
  })

  test("#given no platform arg #when messenger_status runs #then every platform is reported with transport presence", async () => {
    // given
    const harness = await makeHarness({ deps: { transports: {} } })

    // when
    const result = await call(harness.tools, "messenger_status", {})

    // then
    const platforms = result["platforms"] as Record<string, Record<string, unknown>>
    expect(Object.keys(platforms).sort()).toEqual(["discord", "slack", "telegram"])
    expect(platforms["telegram"]?.["configured"]).toBe(true)
    expect(platforms["telegram"]?.["transportPresent"]).toBe(false)
    expect(platforms["telegram"]?.["ledgerCount"]).toBe(0)
    expect(JSON.stringify(result)).not.toContain(SENTINEL)
  })

  test("#given an invalid platform #when messenger_status runs #then it refuses listing valid platforms", async () => {
    // given
    const harness = await makeHarness()

    // when
    const result = await call(harness.tools, "messenger_status", { platform: "signal" })

    // then
    expect(result["ok"]).toBe(false)
    expect(result["code"]).toBe("invalid_platform")
    expect(result["validPlatforms"]).toEqual([...MESSENGER_PLATFORMS])
  })

  test("#given a literal-looking token ref in config #when messenger_status runs #then the ref is reported invalid and never echoed", async () => {
    // given
    const config = baseConfig()
    setPlatform(config, "telegram", { tokenRef: SENTINEL, channels: ["chan-1"] })
    const harness = await makeHarness({ config })

    // when
    const result = await call(harness.tools, "messenger_status", { platform: "telegram" })

    // then
    const platforms = result["platforms"] as Record<string, Record<string, unknown>>
    expect(platforms["telegram"]?.["configured"]).toBe(false)
    expect(platforms["telegram"]?.["tokenRefInvalid"]).toBe(true)
    expect(JSON.stringify(result)).not.toContain(SENTINEL)
  })
})

describe("messenger_transcribe", () => {
  test("#given a fake STT runner and argv template #when transcribe runs #then placeholders substitute as single argv elements and output trims", async () => {
    // given
    const seen: SttRunInput[] = []
    const config = baseConfig()
    config.sttArgv = ["stt-cli", "--file", "{file}", "--lang", "{language}"]
    const harness = await makeHarness({
      config,
      deps: {
        sttRunner: async (input: SttRunInput) => {
          seen.push(input)
          return { stdout: "  hello transcript \n" }
        },
      },
    })
    const filePath = writeTempFile(harness.dataDir, "voice.ogg", "fake-audio")

    // when
    const result = await call(harness.tools, "messenger_transcribe", { filePath, language: "en" })

    // then
    expect(result["ok"]).toBe(true)
    expect(result["transcript"]).toBe("hello transcript")
    expect(result["chars"]).toBe("hello transcript".length)
    expect(seen).toHaveLength(1)
    expect(seen[0]?.argv).toEqual(["stt-cli", "--file", filePath, "--lang", "en"])
  })

  test("#given STT output that is whitespace only #when transcribe runs #then it refuses empty_transcript", async () => {
    // given
    const config = baseConfig()
    config.sttArgv = ["stt-cli", "{file}"]
    const harness = await makeHarness({ config, deps: { sttRunner: async () => ({ stdout: "  \n " }) } })
    const filePath = writeTempFile(harness.dataDir, "voice.ogg", "fake-audio")

    // when
    const result = await call(harness.tools, "messenger_transcribe", { filePath })

    // then
    expect(result["ok"]).toBe(false)
    expect(result["code"]).toBe("empty_transcript")
  })

  test("#given no STT runner #when transcribe runs #then it refuses stt_not_configured", async () => {
    // given
    const config = baseConfig()
    config.sttArgv = ["stt-cli", "{file}"]
    const harness = await makeHarness({ config })
    const filePath = writeTempFile(harness.dataDir, "voice.ogg", "fake-audio")

    // when
    const result = await call(harness.tools, "messenger_transcribe", { filePath })

    // then
    expect(result["ok"]).toBe(false)
    expect(result["code"]).toBe("stt_not_configured")
  })

  test("#given a runner but no sttArgv template #when transcribe runs #then it refuses stt_argv_not_configured", async () => {
    // given
    const harness = await makeHarness({ deps: { sttRunner: async () => ({ stdout: "x" }) } })
    const filePath = writeTempFile(harness.dataDir, "voice.ogg", "fake-audio")

    // when
    const result = await call(harness.tools, "messenger_transcribe", { filePath })

    // then
    expect(result["ok"]).toBe(false)
    expect(result["code"]).toBe("stt_argv_not_configured")
    expect(result["configField"]).toBe("sttArgv")
  })

  test("#given a missing audio file #when transcribe runs #then it refuses before the runner is called", async () => {
    // given
    let calls = 0
    const config = baseConfig()
    config.sttArgv = ["stt-cli", "{file}"]
    const harness = await makeHarness({
      config,
      deps: {
        sttRunner: async () => {
          calls += 1
          return { stdout: "x" }
        },
      },
    })

    // when
    const result = await call(harness.tools, "messenger_transcribe", { filePath: join(harness.dataDir, "missing.ogg") })

    // then
    expect(result["ok"]).toBe(false)
    expect(result["code"]).toBe("file_not_found")
    expect(calls).toBe(0)
  })
})

describe("fetchFn default transports", () => {
  test("#given a fake fetchFn #when a telegram post runs #then the bot URL carries the token inside the fake only and the result is clean", async () => {
    // given
    const urls: string[] = []
    const fakeFetch = async (input: Parameters<typeof fetch>[0]): Promise<Response> => {
      urls.push(String(input))
      return {
        status: 200,
        ok: true,
        json: async () => ({ ok: true, result: { message_id: 42 } }),
        text: async () => "",
      } as unknown as Response
    }
    const harness = await makeHarness({ deps: { transports: {}, fetchFn: fakeFetch as unknown as typeof fetch } })

    // when
    const result = await call(harness.tools, "messenger_send", { platform: "telegram", op: "post", channel: "chan-1", text: "hello via fetch" })

    // then
    expect(result["ok"]).toBe(true)
    expect(result["messageId"]).toBe("42")
    expect(urls).toHaveLength(1)
    expect(urls[0]).toContain(SENTINEL)
    expect(JSON.stringify(result)).not.toContain(SENTINEL)
  })

  test("#given a fake fetchFn returning a slack error payload #when a slack post runs #then it refuses transport_send_failed without the token", async () => {
    // given
    const fakeFetch = async (): Promise<Response> => {
      return {
        status: 200,
        ok: true,
        json: async () => ({ ok: false, error: "channel_not_found" }),
        text: async () => "",
      } as unknown as Response
    }
    const harness = await makeHarness({ deps: { transports: {}, fetchFn: fakeFetch as unknown as typeof fetch } })

    // when
    const result = await call(harness.tools, "messenger_send", { platform: "slack", op: "post", channel: "C123456", text: "hello" })

    // then
    expect(result["ok"]).toBe(false)
    expect(result["code"]).toBe("transport_send_failed")
    expect(String(result["error"])).toContain("channel_not_found")
    expect(JSON.stringify(result)).not.toContain(SENTINEL)
  })
})
