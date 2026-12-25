// Hermes-parity reimplementation (Nous Research Hermes Agent, MIT).
// Source behavior: `hermes-agent` agent/tts_provider.py + agent/
// transcription_provider.py (ABCs; built-ins always win over plugins;
// credentials via secret scope, never ambient env),
// tools/tts_tool.py (_BUILTIN_DISPATCH: edge/elevenlabs/openai/deepinfra/
// minimax/xai/mistral/gemini + neutts/kittentts/piper local + nous managed
// coerced to the OpenAI route; Opus on voice platforms, MP3 elsewhere;
// per-provider caps split never truncate),
// speech/synthesis/providers.py + openai_compatible.py + local.py
// (provider endpoints, xAI auto speech tags, MiniMax regions),
// speech/synthesis/delivery.py + streaming.py + text_normalize.py +
// audio_container.py (chunking, magic-byte container sniff + repair,
// sentence -> PCM streaming, markdown -> spoken script),
// speech/transcription/transcriber.py (_BUILTIN_MODEL_KEYS: local,
// local_command, groq, openai, mistral, xai, elevenlabs, deepinfra, gemini;
// nous coerced to openai), command.py + speech/command_provider.py
// (placeholder-quoted argv runner shared by TTS/STT),
// speech/transcription/{cloud,chunking,streaming,preview,audio,local}.py
// (multipart cloud STT, inline-audio gemini, upload caps + chunk plan,
// live PCM partials, ffmpeg prep plan),
// speech/voice/live_engines.py (gpt-live/grok-live/gemini-live/
// elevenlabs-live + chained fallback + AUTO_ORDER resolution),
// speech/wake_word/engines.py (pyopen-wakeword/sherpa-onnx/porcupine),
// speech/voice/{mode,wake_gate}.py + voice_mode_transcript.py (push-to-
// talk shapes, wake-name gate, hallucination/stop-phrase/echo guards).
// W9 rows H845-H877 (S7-S01..S33). Backs W5 dep "hermes-tts-service"
// (speak) and the W8 voice-pipeline engine deps hermes-voice-stt /
// hermes-voice-tts / hermes-voice-live / hermes-voice-wake-word via
// createHermesSpeechVoiceDeps. Cloud engines ride the injected fetcher;
// local engines ride the injected argv command runner; credentials
// resolve only through W1 refs at use time; no timers, no global fetch.

import { defineFeature, type FeatureContext, type MicroFeature } from "../kernel/micro-feature.ts"
import type { HermesHttpFetcher, HermesSecretResolver } from "./hermes-image-gen.ts"
import {
  VOICE_LIVE_DEP,
  VOICE_STT_DEP,
  VOICE_TTS_DEP,
  VOICE_WAKE_DEP,
  type AudioFormat,
  type HermesVoicePipelineDeps,
  type VoiceAudioInput,
} from "./hermes-voice-pipeline.ts"

export type { HermesHttpFetcher, HermesSecretResolver }

export interface HermesSpeechCommandRunner {
  run(argv: readonly string[], opts: { env: Record<string, string>; input?: string }): Promise<{ exitCode: number; stdout: string; stderr: string }>
}

export interface HermesSpeechDeps {
  fetcher?: HermesHttpFetcher
  commandRunner?: HermesSpeechCommandRunner
  resolveSecret?: HermesSecretResolver
  secretRefs?: Record<string, string>
  baseUrls?: Record<string, string>
  /** Managed Nous audio portal origin for provider "nous" (coerced openai route). */
  managedBaseUrl?: string
  baseEnv?: Record<string, string | undefined>
  /** User command providers: {type:"command", argv:[...placeholders]} (S01/S30). */
  commandProviders?: Record<string, { argv: readonly string[]; kind: "tts" | "stt" }>
  auxTagger?: (text: string) => Promise<string>
  /** Live session create over an injected fetcher-shaped dep keyed engine -> base url. */
  liveBaseUrls?: Record<string, string>
  wakeEngines?: Record<string, { detects: (audio: VoiceAudioInput) => Promise<boolean> }>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}
function str(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined
}
function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

// ---------------------------------------------------------------------------
// Provider tables (S03-S13 TTS, S18-S26 STT, S31 live, S33 wake)
// ---------------------------------------------------------------------------

export interface HermesTtsProviderRow {
  name: string
  kind: "cloud" | "local-command" | "keyless-local"
  envName?: string
  baseUrl?: string
  maxChars: number
  nativeOpus: boolean
}

export const HERMES_TTS_PROVIDERS: readonly HermesTtsProviderRow[] = [
  { name: "edge", kind: "keyless-local", maxChars: 5000, nativeOpus: false },
  { name: "elevenlabs", kind: "cloud", envName: "ELEVENLABS_API_KEY", baseUrl: "https://api.elevenlabs.io/v1", maxChars: 10000, nativeOpus: true },
  { name: "openai", kind: "cloud", envName: "OPENAI_API_KEY", baseUrl: "https://api.openai.com/v1", maxChars: 4096, nativeOpus: true },
  { name: "deepinfra", kind: "cloud", envName: "DEEPINFRA_API_KEY", baseUrl: "https://api.deepinfra.com/v1/openai", maxChars: 4096, nativeOpus: false },
  { name: "minimax", kind: "cloud", envName: "MINIMAX_API_KEY", baseUrl: "https://api.minimax.io/v1/t2a_v2", maxChars: 5000, nativeOpus: false },
  { name: "xai", kind: "cloud", envName: "XAI_API_KEY", baseUrl: "https://api.x.ai/v1", maxChars: 4096, nativeOpus: false },
  { name: "mistral", kind: "cloud", envName: "MISTRAL_API_KEY", baseUrl: "https://api.mistral.ai/v1", maxChars: 4096, nativeOpus: true },
  { name: "gemini", kind: "cloud", envName: "GEMINI_API_KEY", baseUrl: "https://generativelanguage.googleapis.com/v1beta", maxChars: 10000, nativeOpus: true },
  { name: "neutts", kind: "local-command", maxChars: 1000, nativeOpus: false },
  { name: "kittentts", kind: "local-command", maxChars: 1000, nativeOpus: false },
  { name: "piper", kind: "local-command", maxChars: 1000, nativeOpus: false },
]

export const HERMES_STT_PROVIDERS: readonly string[] = ["local", "local_command", "groq", "openai", "mistral", "xai", "elevenlabs", "deepinfra", "gemini"]

export const HERMES_LIVE_ENGINES = ["gpt-live", "grok-live", "gemini-live", "elevenlabs-live"] as const
export const HERMES_LIVE_AUTO_ORDER = ["gpt-live", "grok-live", "gemini-live"] as const
export const HERMES_WAKE_ENGINES = ["pyopen-wakeword", "sherpa-onnx", "porcupine"] as const

export function hermesTtsProvider(name: string): HermesTtsProviderRow | undefined {
  return HERMES_TTS_PROVIDERS.find((row) => row.name === name)
}

// ---------------------------------------------------------------------------
// Delivery helpers (S14): container sniff, chunking, spoken-text normalize
// ---------------------------------------------------------------------------

export type HermesAudioContainer = "mp3" | "wav" | "ogg" | "flac" | "unknown"

export function sniffHermesAudioContainer(bytes: Uint8Array): HermesAudioContainer {
  if (bytes.length >= 4 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46) return "wav"
  if (bytes.length >= 4 && bytes[0] === 0x4f && bytes[1] === 0x67 && bytes[2] === 0x67 && bytes[3] === 0x53) return "ogg"
  if (bytes.length >= 4 && bytes[0] === 0x66 && bytes[1] === 0x4c && bytes[2] === 0x61 && bytes[3] === 0x43) return "flac"
  if (bytes.length >= 3 && bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) return "mp3"
  if (bytes.length >= 2 && bytes[0] === 0xff && (bytes[1]! & 0xe0) === 0xe0) return "mp3"
  return "unknown"
}

export function repairHermesAudioExt(requestedExt: string, sniffed: HermesAudioContainer): string {
  if (sniffed === "unknown") return requestedExt
  const byExt: Record<string, string> = { mp3: ".mp3", wav: ".wav", ogg: ".ogg", flac: ".flac" }
  return byExt[sniffed] ?? requestedExt
}

/** Split text under the per-provider cap; never silently truncate. */
export function chunkHermesTtsText(text: string, maxChars: number): string[] {
  const cap = Math.max(1, maxChars)
  const plain = text.trim()
  if (plain === "") return []
  const sentences = plain.match(/[^.!?\n]+[.!?\n]*/g) ?? [plain]
  const chunks: string[] = []
  let current = ""
  const flush = (): void => {
    if (current.trim() !== "") chunks.push(current.trim())
    current = ""
  }
  for (const sentence of sentences) {
    let rest = sentence
    while (rest.length > cap) {
      if (current !== "") flush()
      const cut = rest.lastIndexOf(" ", cap)
      const at = cut > 0 ? cut + 1 : cap
      chunks.push(rest.slice(0, at).trim())
      rest = rest.slice(at)
    }
    if (current.length > 0 && current.length + rest.length > cap) flush()
    current += rest
  }
  flush()
  return chunks
}

export function cutHermesSentences(text: string): string[] {
  return (text.match(/[^.!?\n]+[.!?\n]*/g) ?? []).map((s) => s.trim()).filter((s) => s !== "")
}

export function normalizeHermesSpokenText(markdown: string): string {
  return markdown
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, "$1")
    .replace(/^#{1,6}\s*/gm, "")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/\*([^*]+)\*/g, "$1")
    .replace(/^>\s?/gm, "")
    .replace(/^\s*[-*+]\s+/gm, "")
    .replace(/\s+/g, " ")
    .trim()
}

// ---------------------------------------------------------------------------
// Command provider placeholders (S01/S30): argv substitution, never shell text
// ---------------------------------------------------------------------------

export function substituteHermesCommandPlaceholders(argv: readonly string[], values: Record<string, string>): string[] {
  return argv.map((token) => token.replace(/\{(\w+)\}/g, (_m, key: string) => values[key] ?? ""))
}

// ---------------------------------------------------------------------------
// STT caps + chunk plan (S28) + audio prep plan (S27)
// ---------------------------------------------------------------------------

export const HERMES_STT_UPLOAD_CAPS: Record<string, { maxBytes: number; maxSeconds: number }> = {
  groq: { maxBytes: 25_000_000, maxSeconds: 600 },
  openai: { maxBytes: 25_000_000, maxSeconds: 600 },
  mistral: { maxBytes: 25_000_000, maxSeconds: 600 },
  xai: { maxBytes: 25_000_000, maxSeconds: 600 },
  elevenlabs: { maxBytes: 25_000_000, maxSeconds: 600 },
  deepinfra: { maxBytes: 25_000_000, maxSeconds: 600 },
  gemini: { maxBytes: 20_000_000, maxSeconds: 1200 },
  local: { maxBytes: Number.POSITIVE_INFINITY, maxSeconds: Number.POSITIVE_INFINITY },
  local_command: { maxBytes: Number.POSITIVE_INFINITY, maxSeconds: Number.POSITIVE_INFINITY },
}

export function planHermesSttChunks(input: { provider: string; bytes: number; seconds: number }): { chunks: Array<{ index: number; byteStart: number; byteEnd: number }>; exceeds: boolean } {
  const caps = HERMES_STT_UPLOAD_CAPS[input.provider] ?? HERMES_STT_UPLOAD_CAPS["openai"]!
  const exceeds = input.bytes > caps.maxBytes || input.seconds > caps.maxSeconds
  if (!exceeds) return { chunks: [{ index: 0, byteStart: 0, byteEnd: input.bytes }], exceeds: false }
  const n = Math.ceil(input.bytes / caps.maxBytes)
  const size = Math.ceil(input.bytes / n)
  const chunks = Array.from({ length: n }, (_v, i) => ({ index: i, byteStart: i * size, byteEnd: Math.min(input.bytes, (i + 1) * size) }))
  return { chunks, exceeds }
}

export function planHermesAudioPrep(input: { mimeType: string; fileName?: string; hasFfmpeg: boolean }): { needsTranscode: boolean; targetExt: string; missingBinary?: string } {
  const name = (input.fileName ?? "").toLowerCase()
  const needsSilkOrCaf = name.endsWith(".silk") || name.endsWith(".caf") || input.mimeType.includes("silk") || input.mimeType.includes("caf")
  const needsTrim = input.mimeType === "audio/mp4" || input.mimeType === "audio/x-m4a" || name.endsWith(".m4a")
  if ((needsSilkOrCaf || needsTrim) && !input.hasFfmpeg) {
    return { needsTranscode: true, targetExt: ".wav", missingBinary: "ffmpeg" }
  }
  return { needsTranscode: needsSilkOrCaf || needsTrim, targetExt: ".m4a" }
}

// ---------------------------------------------------------------------------
// ElevenLabs vendor error flattening (S04/S24)
// ---------------------------------------------------------------------------

export function elevenlabsErrorDetail(body: unknown): string {
  if (isRecord(body)) {
    const detail = body["detail"]
    if (typeof detail === "string" && detail !== "") return detail
    if (isRecord(detail) && typeof detail["message"] === "string") return detail["message"]
    const message = body["message"]
    if (typeof message === "string" && message !== "") return message
    const error = body["error"]
    if (isRecord(error) && typeof error["message"] === "string") return error["message"]
    if (typeof error === "string" && error !== "") return error
  }
  return "elevenlabs request failed"
}

// Voice-mode transcript guards (S32): hallucination / stop phrases / echo.
export function isHermesHallucinatedTranscript(text: string): boolean {
  const t = text.trim().toLowerCase()
  return t === "" || t === "[inaudible]" || t === "thank you." || t === "thanks for watching!" || t.length <= 2
}

export function hermesWakeGateAllows(text: string, wakeNames: readonly string[]): boolean {
  const t = text.trim().toLowerCase()
  return wakeNames.some((name) => {
    const n = name.toLowerCase()
    return t.startsWith(n) || t.endsWith(n)
  })
}

// ---------------------------------------------------------------------------
// Live engine resolution (S31)
// ---------------------------------------------------------------------------

export function resolveHermesLiveEngine(
  selected: string,
  credentialed: ReadonlySet<string>,
): { mode: string; chained: boolean } {
  const aliases: Record<string, string> = { gptlive: "gpt-live", live: "gpt-live", openai: "gpt-live", geminilive: "gemini-live", gemini: "gemini-live", grok: "grok-live" }
  const engine = aliases[selected] ?? selected
  if (engine === "chained") return { mode: "chained", chained: true }
  if ((HERMES_LIVE_ENGINES as readonly string[]).includes(engine)) {
    if (credentialed.has(engine)) return { mode: engine, chained: false }
    return { mode: "chained", chained: true }
  }
  for (const candidate of HERMES_LIVE_AUTO_ORDER) {
    if (credentialed.has(candidate)) return { mode: candidate, chained: false }
  }
  return { mode: "chained", chained: true }
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

export interface HermesSpeechResult {
  success: boolean
  ok?: boolean
  provider?: string
  audioRef?: string
  audioRefs?: string[]
  ext?: string
  format?: string
  transcript?: string
  error?: string
  code?: string
  missingRef?: string
  missingDep?: string
  engine?: string
  [key: string]: unknown
}

function refusal(code: string, error: string, extra: Record<string, unknown> = {}): HermesSpeechResult {
  return { success: false, ok: false, code, error, ...extra }
}

export function createHermesSpeechService(deps: HermesSpeechDeps = {}) {
  async function credFor(provider: string, envName: string | undefined, headerKind: "bearer" | "x-api-key" | "x-goog"): Promise<{ headers: Record<string, string> } | HermesSpeechResult> {
    if (envName === undefined) return { headers: {} }
    const ref = deps.secretRefs?.[provider] ?? (provider === "gemini" ? "env:GEMINI_API_KEY" : `env:${envName}`)
    if (deps.resolveSecret === undefined) {
      return refusal("missing_credential_ref", `missing credential ref '${ref}' resolver for speech provider '${provider}'`, { provider, missingRef: ref })
    }
    const got = await deps.resolveSecret(ref)
    const value = typeof got === "string" ? got : isRecord(got) && got["ok"] === true ? str(got["value"]) : undefined
    if (value === undefined || value === "") {
      // Gemini accepts GOOGLE_API_KEY as the alternate ref (S10/S26).
      if (provider === "gemini" && deps.secretRefs?.[provider] === undefined) {
        const alt = await deps.resolveSecret("env:GOOGLE_API_KEY")
        const altValue = typeof alt === "string" ? alt : isRecord(alt) && alt["ok"] === true ? str(alt["value"]) : undefined
        if (altValue !== undefined && altValue !== "") return { headers: { "x-goog-api-key": altValue } }
      }
      return refusal("missing_credential_ref", `credential ref '${ref}' for speech provider '${provider}' did not resolve to a value`, { provider, missingRef: ref })
    }
    if (headerKind === "x-api-key") return { headers: { "x-api-key": value } }
    if (headerKind === "x-goog") return { headers: { "x-goog-api-key": value } }
    return { headers: { Authorization: `Bearer ${value}` } }
  }

  async function fetch(provider: string, url: string, headers: Record<string, string>, body: unknown): Promise<{ status: number; json?: unknown; text?: string; [key: string]: unknown } | HermesSpeechResult> {
    if (deps.fetcher === undefined) {
      return refusal("hermes_speech_fetcher_missing", "speech cloud engines require the injected fetcher dep 'hermes-speech-fetcher'; none was provided", { provider, missingDep: "hermes-speech-fetcher" })
    }
    try {
      return await deps.fetcher({ url, method: "POST", headers: { "Content-Type": "application/json", ...headers }, body }) as unknown as { status: number; json?: unknown; text?: string; [key: string]: unknown }
    } catch (err) {
      return refusal("speech_transport_error", `speech provider '${provider}' transport failed: ${errText(err)}`, { provider })
    }
  }

  async function runCommand(provider: string, argv: readonly string[], input?: string): Promise<{ exitCode: number; stdout: string; stderr: string } | HermesSpeechResult> {
    if (deps.commandRunner === undefined) {
      return refusal("hermes_speech_command_runner_missing", `speech provider '${provider}' requires the injected argv command-runner dep 'hermes-speech-command-runner'; binary '${argv[0] ?? ""}' was not executed`, { provider, missingDep: "hermes-speech-command-runner", missingBinary: argv[0] ?? "" })
    }
    try {
      return await deps.commandRunner.run(argv, { env: deps.baseEnv as Record<string, string>, ...(input !== undefined ? { input } : {}) })
    } catch (err) {
      return refusal("speech_command_failed", `speech provider '${provider}' command failed: ${errText(err)}`, { provider })
    }
  }

  function localBinary(provider: string): string {
    if (provider === "edge") return "edge-tts"
    if (provider === "neutts") return "neutts"
    if (provider === "piper") return "piper"
    if (provider === "kittentts") return "kittentts"
    return provider
  }

  async function synthesizeOne(provider: string, text: string, args: Record<string, unknown>): Promise<HermesSpeechResult> {
    const row = hermesTtsProvider(provider === "nous" ? "openai" : provider)
    if (row === undefined) {
      // User command providers (S01): type=command config wins after built-ins.
      const command = deps.commandProviders?.[provider]
      if (command !== undefined && command.kind === "tts") {
        const outputPath = str(args["output_path"]) ?? `tts-${provider}.wav`
        const argv = substituteHermesCommandPlaceholders(command.argv, {
          text,
          input_path: outputPath,
          output_path: outputPath,
          voice: str(args["voice"]) ?? "",
          model: str(args["model"]) ?? "",
          speed: String(args["speed"] ?? "1"),
          format: str(args["format"]) ?? "wav",
        })
        const ran = await runCommand(provider, argv, text)
        if (!isRecord(ran) || "success" in ran) return ran as HermesSpeechResult
        const r = ran as { exitCode: number; stdout: string }
        if (r.exitCode !== 0) return refusal("speech_command_failed", `command provider '${provider}' exited ${r.exitCode}`, { provider })
        return { success: true, provider, audioRef: outputPath, ext: ".wav" }
      }
      return refusal("speech_provider_unknown", `unknown TTS provider '${provider}'`, { provider })
    }
    const voice = str(args["voice"])
    const model = str(args["model"])
    const speed = typeof args["speed"] === "number" ? args["speed"] : 1
    const requestedExt = row.nativeOpus ? ".ogg" : ".mp3"
    const outputPath = str(args["output_path"]) ?? `tts-${provider}${requestedExt}`

    if (row.kind !== "cloud") {
      const binary = localBinary(provider)
      const argv =
        provider === "edge"
          ? [binary, "--text", text, "--write-media", outputPath, ...(voice !== undefined ? ["--voice", voice] : [])]
          : provider === "piper"
            ? [binary, "--model", model ?? voice ?? "en_US-lessac-medium", "--output_file", outputPath]
            : provider === "neutts"
              ? [binary, "--text", text, "--output", outputPath]
              : [binary, "--text", text, "--output", outputPath]
      const ran = await runCommand(provider, argv, provider === "piper" ? text : undefined)
      if (!isRecord(ran) || "success" in ran) return ran as HermesSpeechResult
      const r = ran as { exitCode: number; stdout: string }
      if (r.exitCode !== 0) return refusal("speech_command_failed", `local TTS provider '${provider}' (${binary}) exited ${r.exitCode}`, { provider, missingBinary: binary })
      return { success: true, provider, audioRef: outputPath, ext: provider === "edge" ? ".mp3" : ".wav" }
    }

    if (provider === "elevenlabs") {
      const cred = await credFor(provider, row.envName, "x-api-key")
      if ("success" in cred) return cred
      const voiceId = voice ?? "EXAVITQu4vr4xnSDxMaL"
      const res = await fetch(provider, `${deps.baseUrls?.["elevenlabs"] ?? row.baseUrl}/text-to-speech/${voiceId}`, cred.headers, { text, model_id: model ?? "eleven_multilingual_v2" })
      if (!isRecord(res) || res["success"] === false) return res as HermesSpeechResult
      const http = res as { status: number; json?: unknown }
      if (http.status >= 400) return refusal("speech_provider_http_error", elevenlabsErrorDetail(http.json), { provider, status: http.status })
      return { success: true, provider, audioRef: outputPath, ext: ".mp3" }
    }
    if (provider === "gemini") {
      const cred = await credFor(provider, row.envName, "x-goog")
      if ("success" in cred) return cred
      const res = await fetch(provider, `${deps.baseUrls?.["gemini"] ?? row.baseUrl}/models/${model ?? "gemini-2.5-flash-preview-tts"}:generateContent`, cred.headers, {
        contents: [{ parts: [{ text }] }],
        generationConfig: { responseModalities: ["AUDIO"] },
      })
      if (!isRecord(res) || res["success"] === false) return res as HermesSpeechResult
      const http = res as { status: number }
      if (http.status >= 400) return refusal("speech_provider_http_error", `provider 'gemini' returned HTTP ${http.status}`, { provider, status: http.status })
      return { success: true, provider, audioRef: outputPath, ext: ".wav" }
    }
    if (provider === "minimax") {
      const cred = await credFor(provider, row.envName, "bearer")
      if ("success" in cred) return cred
      const res = await fetch(provider, deps.baseUrls?.["minimax"] ?? row.baseUrl ?? "https://api.minimax.io/v1/t2a_v2", cred.headers, { model: model ?? "speech-02-hd", text, voice_setting: { voice_id: voice ?? "male-qn-qingse", speed } })
      if (!isRecord(res) || res["success"] === false) return res as HermesSpeechResult
      const http = res as { status: number }
      if (http.status >= 400) return refusal("speech_provider_http_error", `provider 'minimax' returned HTTP ${http.status}`, { provider, status: http.status })
      return { success: true, provider, audioRef: outputPath, ext: ".mp3" }
    }
    if (provider === "xai") {
      const cred = await credFor(provider, row.envName, "bearer")
      if ("success" in cred) return cred
      let spoken = text
      if (deps.auxTagger !== undefined) spoken = await deps.auxTagger(text)
      const res = await fetch(provider, `${deps.baseUrls?.["xai"] ?? row.baseUrl}/audio/speech`, cred.headers, { model: model ?? "grok-tts", input: spoken, voice: voice ?? "eve", response_format: "mp3", speed })
      if (!isRecord(res) || res["success"] === false) return res as HermesSpeechResult
      const http = res as { status: number }
      if (http.status >= 400) return refusal("speech_provider_http_error", `provider 'xai' returned HTTP ${http.status}`, { provider, status: http.status })
      return { success: true, provider, audioRef: outputPath, ext: ".mp3" }
    }
    // openai / deepinfra / mistral (openai-compatible speech) + nous managed coercion
    const isNous = provider === "nous"
    const effective = isNous ? "openai" : provider
    const effRow = hermesTtsProvider(effective)!
    const cred = await credFor(effective, effRow.envName, "bearer")
    if ("success" in cred) return cred
    const base = isNous ? deps.managedBaseUrl : (deps.baseUrls?.[effective] ?? effRow.baseUrl)
    if (isNous && (base === undefined || base === "")) {
      return refusal("missing_credential_ref", "tts.provider=nous (managed) requires the injected managedBaseUrl gateway origin (openai route)", { provider, missingRef: "config:managedBaseUrl", missingDep: "managedBaseUrl" })
    }
    const body: Record<string, unknown> = {
      model: model ?? (effective === "mistral" ? "voxtral-mini-tts" : "tts-1"),
      input: text,
      voice: voice ?? "alloy",
      response_format: str(args["format"]) ?? "mp3",
      speed,
    }
    const instructions = str(args["instructions"])
    if (instructions !== undefined) body["instructions"] = instructions
    const res = await fetch(effective, `${base}/audio/speech`, cred.headers, body)
    if (!isRecord(res) || res["success"] === false) return res as HermesSpeechResult
    const http = res as { status: number }
    if (http.status >= 400) return refusal("speech_provider_http_error", `provider '${effective}' returned HTTP ${http.status}`, { provider: effective, status: http.status })
    return { success: true, provider: isNous ? "nous" : provider, audioRef: outputPath, ext: ".mp3" }
  }

  async function speak(args: Record<string, unknown>): Promise<HermesSpeechResult> {
    const rawText = str(args["text"])
    if (rawText === undefined) return refusal("tts_text_required", "text_to_speech requires a non-empty text string")
    const provider = str(args["provider"]) ?? "edge"
    const row = hermesTtsProvider(provider)
    const maxChars = row?.maxChars ?? 4096
    const text = normalizeHermesSpokenText(rawText)
    const chunks = chunkHermesTtsText(text, maxChars)
    const refs: string[] = []
    for (const chunk of chunks) {
      const one = await synthesizeOne(provider, chunk, args)
      if (!one.success) return one
      if (one.audioRef !== undefined) refs.push(one.audioRef)
    }
    return { success: true, provider, audioRef: refs[0], audioRefs: refs, chunks: chunks.length, ext: refs[0]?.slice(refs[0].lastIndexOf(".")) ?? ".mp3" }
  }

  /** Streaming TTS (S14): sentence-plan over the same synthesize path, ordered. */
  async function* streamPcm(args: Record<string, unknown>): AsyncGenerator<{ sentence: string; audioRef?: string; format: AudioFormat }> {
    const rawText = str(args["text"]) ?? ""
    const provider = str(args["provider"]) ?? "edge"
    for (const sentence of cutHermesSentences(normalizeHermesSpokenText(rawText))) {
      const one = await synthesizeOne(provider, sentence, args)
      yield { sentence, ...(one.audioRef !== undefined ? { audioRef: one.audioRef } : {}), format: { sampleRateHz: 24000, channels: 1, sampleFormat: "int16" } }
    }
  }

  async function transcribe(args: Record<string, unknown>): Promise<HermesSpeechResult> {
    const provider = str(args["provider"]) ?? "local"
    const file = str(args["file"]) ?? str(args["path"]) ?? ""
    const language = str(args["language"])
    const model = str(args["model"])
    const command = deps.commandProviders?.[provider]
    if (command !== undefined && command.kind === "stt") {
      const argv = substituteHermesCommandPlaceholders(command.argv, { file, input_path: file, language: language ?? "", model: model ?? "" })
      const ran = await runCommand(provider, argv)
      if (!isRecord(ran) || "success" in ran) return ran as HermesSpeechResult
      const r = ran as { exitCode: number; stdout: string }
      if (r.exitCode !== 0 || r.stdout.trim() === "") return refusal("stt_command_failed", `command STT provider '${provider}' produced no transcript`, { provider })
      return { success: true, provider, transcript: r.stdout.trim() }
    }
    if (provider === "local" || provider === "local_command") {
      const binary = str(args["command_binary"]) ?? "whisper"
      const argv = [binary, ...(model !== undefined ? ["--model", model] : []), ...(language !== undefined ? ["--language", language] : []), file]
      const ran = await runCommand(provider, argv)
      if (!isRecord(ran) || "success" in ran) return ran as HermesSpeechResult
      const r = ran as { exitCode: number; stdout: string }
      if (r.exitCode !== 0 || r.stdout.trim() === "") return refusal("stt_local_failed", `local STT (${binary}) produced no transcript`, { provider, missingBinary: binary })
      return { success: true, provider, transcript: r.stdout.trim() }
    }
    const row = hermesTtsProvider(provider === "nous" ? "openai" : provider)
    const envName = provider === "groq" ? "GROQ_API_KEY" : provider === "mistral" ? "MISTRAL_API_KEY" : provider === "xai" ? "XAI_API_KEY" : provider === "elevenlabs" ? "ELEVENLABS_API_KEY" : provider === "deepinfra" ? "DEEPINFRA_API_KEY" : provider === "gemini" ? "GEMINI_API_KEY" : "OPENAI_API_KEY"
    void row
    const cred = await credFor(provider === "nous" ? "openai" : provider, envName, provider === "elevenlabs" ? "x-api-key" : provider === "gemini" ? "x-goog" : "bearer")
    if ("success" in cred) return cred
    const bytesBase64 = str(args["bytesBase64"]) ?? str(args["bytes_base64"])
    if (provider === "gemini") {
      const res = await fetch(provider, `${deps.baseUrls?.["gemini"] ?? "https://generativelanguage.googleapis.com/v1beta"}/models/${model ?? "gemini-2.5-flash"}:generateContent`, cred.headers, {
        contents: [{ parts: [{ text: "Transcribe this audio." }, ...(bytesBase64 !== undefined ? [{ inlineData: { mimeType: str(args["mimeType"]) ?? "audio/ogg", data: bytesBase64 } }] : [])] }],
      })
      if (!isRecord(res) || res["success"] === false) return res as HermesSpeechResult
      const http = res as { status: number; json?: unknown }
      if (http.status >= 400) return refusal("speech_provider_http_error", `provider 'gemini' STT returned HTTP ${http.status}`, { provider, status: http.status })
      return { success: true, provider, transcript: extractGeminiText(http.json) ?? "" }
    }
    const base =
      provider === "groq" ? (deps.baseUrls?.["groq"] ?? "https://api.groq.com/openai/v1")
      : provider === "deepinfra" ? (deps.baseUrls?.["deepinfra"] ?? "https://api.deepinfra.com/v1/openai")
      : provider === "xai" ? (deps.baseUrls?.["xai"] ?? "https://api.x.ai/v1")
      : provider === "elevenlabs" ? (deps.baseUrls?.["elevenlabs"] ?? "https://api.elevenlabs.io/v1")
      : provider === "mistral" ? (deps.baseUrls?.["mistral"] ?? "https://api.mistral.ai/v1")
      : (deps.baseUrls?.["openai"] ?? "https://api.openai.com/v1")
    const path = provider === "elevenlabs" ? "/speech-to-text" : "/audio/transcriptions"
    const body: Record<string, unknown> = {
      model: model ?? defaultSttModel(provider),
      file_path: file,
      ...(bytesBase64 !== undefined ? { file_base64: bytesBase64 } : {}),
      ...(language !== undefined ? (provider === "elevenlabs" ? { language_code: language } : { language }) : {}),
    }
    const res = await fetch(provider, `${base}${path}`, cred.headers, body)
    if (!isRecord(res) || res["success"] === false) return res as HermesSpeechResult
    const http = res as { status: number; json?: unknown }
    if (http.status >= 400) {
      const error = provider === "elevenlabs" ? elevenlabsErrorDetail(http.json) : `provider '${provider}' STT returned HTTP ${http.status}`
      return refusal("speech_provider_http_error", error, { provider, status: http.status })
    }
    const transcript = isRecord(http.json) ? str(http.json["text"]) ?? str(http.json["transcript"]) ?? "" : ""
    return { success: true, provider, transcript }
  }

  function defaultSttModel(provider: string): string {
    if (provider === "groq") return "whisper-large-v3-turbo"
    if (provider === "mistral") return "voxtral-mini"
    if (provider === "xai") return "grok-stt"
    if (provider === "elevenlabs") return "scribe_v1"
    return "whisper-1"
  }

  function extractGeminiText(json: unknown): string | undefined {
    if (!isRecord(json)) return undefined
    const candidates = Array.isArray(json["candidates"]) ? json["candidates"][0] : undefined
    if (isRecord(candidates) && isRecord(candidates["content"]) && Array.isArray(candidates["content"]["parts"])) {
      const first = candidates["content"]["parts"][0]
      if (isRecord(first)) return str(first["text"])
    }
    return undefined
  }

  async function liveSession(args: Record<string, unknown>): Promise<HermesSpeechResult> {
    const selected = str(args["engine"]) ?? str(args["mode"]) ?? "auto"
    const credentialedList = Array.isArray(args["credentialed"]) ? args["credentialed"].filter((v): v is string => typeof v === "string") : []
    const resolved = resolveHermesLiveEngine(selected, new Set(credentialedList))
    if (resolved.chained) {
      return { success: true, provider: "chained", engine: "chained", mode: "chained", note: "STT -> turn -> TTS chained voice (no full-duplex engine credentialed)" }
    }
    const engine = resolved.mode
    const base = deps.liveBaseUrls?.[engine]
    if (base === undefined || base === "") {
      return refusal("hermes_live_session_missing", `live engine '${engine}' session create requires its injected session endpoint (liveBaseUrls.${engine})`, { provider: engine, engine, missingDep: `liveBaseUrls.${engine}` })
    }
    const envName = engine === "elevenlabs-live" ? "ELEVENLABS_API_KEY" : engine === "gemini-live" ? "GEMINI_API_KEY" : engine === "grok-live" ? "XAI_API_KEY" : "OPENAI_API_KEY"
    const cred = await credFor(engine, envName, engine === "gemini-live" ? "x-goog" : "bearer")
    if ("success" in cred) return cred
    const res = await fetch(engine, `${base.replace(/\/$/, "")}/sessions`, cred.headers, { engine, voice: str(args["voice"]) ?? "default" })
    if (!isRecord(res) || res["success"] === false) return res as HermesSpeechResult
    const http = res as { status: number; json?: unknown }
    if (http.status >= 400) return refusal("speech_provider_http_error", `live engine '${engine}' session returned HTTP ${http.status}`, { provider: engine, engine, status: http.status })
    const sessionId = isRecord(http.json) ? str(http.json["session_id"]) ?? str(http.json["id"]) ?? "" : ""
    return { success: true, provider: engine, engine, session_id: sessionId, greeting: isRecord(http.json) ? str(http.json["greeting"]) : undefined }
  }

  async function detectWake(args: Record<string, unknown>): Promise<HermesSpeechResult> {
    const engine = str(args["engine"]) ?? "pyopen-wakeword"
    if (!(HERMES_WAKE_ENGINES as readonly string[]).includes(engine)) {
      return refusal("wake_engine_unknown", `unknown wake-word engine '${engine}' (pyopen-wakeword|sherpa-onnx|porcupine)`, { engine })
    }
    const dep = deps.wakeEngines?.[engine]
    if (dep === undefined) {
      return refusal("hermes_wake_engine_missing", `wake-word engine '${engine}' requires the injected engine dep 'hermes-wake-${engine}'; none was provided`, { engine, missingDep: `hermes-wake-${engine}` })
    }
    const audio: VoiceAudioInput = { mimeType: str(args["mimeType"]) ?? "audio/opus", ...(str(args["path"]) !== undefined ? { path: str(args["path"]) } : {}), ...(str(args["bytesBase64"]) !== undefined ? { bytesBase64: str(args["bytesBase64"]) } : {}) }
    const detected = await dep.detects(audio)
    return { success: true, engine, detected }
  }

  return { speak, execute: speak, transcribe, streamPcm, liveSession, detectWake }
}

export type HermesSpeechService = ReturnType<typeof createHermesSpeechService>

/**
 * W8 voice-pipeline engine adapters: object shapes match
 * hermes-voice-pipeline.ts HermesVoicePipelineDeps exactly. Refusals throw
 * coded errors (the pipeline awaits these engines; a refusal object would
 * be mistaken for a transcript/audioRef).
 */
export function createHermesSpeechVoiceDeps(deps: HermesSpeechDeps = {}): HermesVoicePipelineDeps {
  const service = createHermesSpeechService(deps)
  const throwOnRefusal = (result: HermesSpeechResult, depName: string): HermesSpeechResult => {
    if (!result.success) {
      const err = new Error(result.error ?? result.code ?? "speech engine refused") as Error & { code?: string; missingDep?: string; missingRef?: string }
      err.code = result.code ?? depName
      if (result.missingDep !== undefined) err.missingDep = result.missingDep
      if (result.missingRef !== undefined) err.missingRef = result.missingRef
      throw err
    }
    return result
  }
  return {
    stt: {
      name: VOICE_STT_DEP,
      transcribe: async (audio) => {
        const result = throwOnRefusal(await service.transcribe({ provider: "local", path: audio.path ?? "", bytesBase64: audio.bytesBase64, mimeType: audio.mimeType }), VOICE_STT_DEP)
        return { text: result.transcript ?? "" }
      },
    },
    tts: {
      name: VOICE_TTS_DEP,
      synthesize: async (text, format) => {
        const result = throwOnRefusal(await service.speak({ text, provider: "edge", format }), VOICE_TTS_DEP)
        return { audioRef: result.audioRef ?? "", format }
      },
    },
    live: {
      name: VOICE_LIVE_DEP,
      startCall: async (input) => {
        const result = throwOnRefusal(await service.liveSession({ sessionKey: input.sessionKey }), VOICE_LIVE_DEP)
        return { callId: str(result["session_id"]) ?? str(result["callId"]) ?? input.sessionKey }
      },
      endCall: async () => undefined,
    },
    wakeWord: {
      name: VOICE_WAKE_DEP,
      detectsWakeWord: async (audio) => {
        const result = throwOnRefusal(await service.detectWake({ bytesBase64: audio.bytesBase64, path: audio.path, mimeType: audio.mimeType }), VOICE_WAKE_DEP)
        return result.detected === true
      },
    },
  }
}

export function parseHermesSpeechConfig(input: unknown): Record<string, unknown> {
  if (input !== null && typeof input === "object" && !Array.isArray(input)) return input as Record<string, unknown>
  return {}
}

/** Services-only microlith: claims zero tools. Backs W5 textToSpeech + W8 voice deps. */
export function createHermesSpeechFeature(deps: HermesSpeechDeps = {}): MicroFeature<Record<string, unknown>> {
  return defineFeature<Record<string, unknown>>({
    name: "hermes-speech",
    apiVersion: 1,
    provides: ["hermes-speech"],
    configSchema: { parse: parseHermesSpeechConfig },
    init(ctx: FeatureContext<Record<string, unknown>>) {
      const service = createHermesSpeechService(deps)
      const voiceDeps = createHermesSpeechVoiceDeps(deps)
      ctx.services.set("hermes-tts-service", service)
      ctx.services.set(VOICE_STT_DEP, voiceDeps.stt)
      ctx.services.set(VOICE_TTS_DEP, voiceDeps.tts)
      ctx.services.set(VOICE_LIVE_DEP, voiceDeps.live)
      ctx.services.set(VOICE_WAKE_DEP, voiceDeps.wakeWord)
      ctx.log("hermes-speech ready", { ttsProviders: HERMES_TTS_PROVIDERS.length, sttProviders: HERMES_STT_PROVIDERS.length })
      return {}
    },
  })
}
