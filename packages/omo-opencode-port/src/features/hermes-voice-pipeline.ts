// Hermes-parity reimplementation (Nous Research Hermes Agent, MIT).
// Source behavior: hermes-agent gateway/platforms/base.py
// (cache_audio_from_bytes with the mime<->ext union table; WhatsApp
// audio/ogg pinned to .ogg; BlueBubbles image/heic -> .jpg override;
// transcode_to_ogg_opus sidecar rules; Telegram sendAudio mp3/m4a
// partition), gateway/platforms/media_cache.py (DEFAULT_MIME_TO_EXT),
// gateway/platforms/base_image_sniff.py (magic-byte image gate incl.
// ISO-BMFF ftyp HEIC/AVIF), gateway/run_inbound_transcription.py
// (voice notes transcribed before the turn),
// gateway/platforms/base_auto_tts.py (post-handler voice reply in the
// routed profile secret scope), gateway/platforms/
// base_streaming_tts.py (AudioFormat 24kHz/mono/int16, stream handle),
// gateway/streaming_tts_consumer.py, gateway/media_policy.py (local
// delivery allowlist/strict/recency), gateway/media_fetch.py,
// gateway/platforms/base_kanban_media.py (kanban attachment roots),
// gateway/voice_realtime/ (live-call lane).
// W8 rows H589-H596 (S5-V01..V08). Engines are W9-owned injected deps;
// absence refuses by exact engine name. Pure tick machine over an
// injected clock: no timers, no network, no audio devices here.

import { defineFeature, type FeatureContext, type MicroFeature } from "../kernel/micro-feature.ts"
import { redactGatewayEgress, type NormalizedInbound, type NormalizedOutbound } from "./hermes-gateway-core.ts"

// ---------------------------------------------------------------------------
// Engine deps (W9 owns implementations; refusals name them exactly)
// ---------------------------------------------------------------------------

export const VOICE_STT_DEP = "hermes-voice-stt" as const
export const VOICE_TTS_DEP = "hermes-voice-tts" as const
export const VOICE_LIVE_DEP = "hermes-voice-live" as const
export const VOICE_WAKE_DEP = "hermes-voice-wake-word" as const
export const VOICE_TRANSCODE_DEP = "ffmpeg-transcode" as const

export interface VoiceAudioInput {
  bytesBase64?: string
  path?: string
  mimeType: string
  fileName?: string
}

export interface VoiceSttEngine {
  name: string
  transcribe(audio: VoiceAudioInput): Promise<{ text: string; language?: string }>
}

export interface AudioFormat {
  sampleRateHz: number
  channels: number
  sampleFormat: string
}

export const DEFAULT_AUDIO_FORMAT: AudioFormat = { sampleRateHz: 24000, channels: 1, sampleFormat: "int16" }

export interface VoiceTtsEngine {
  name: string
  synthesize(text: string, format: AudioFormat): Promise<{ audioRef: string; format: AudioFormat }>
}

export interface VoiceLiveEngine {
  name: string
  startCall(input: { sessionKey: string; format: AudioFormat }): Promise<{ callId: string }>
  endCall(callId: string): Promise<void>
}

export interface VoiceWakeWordEngine {
  name: string
  detectsWakeWord(audio: VoiceAudioInput): Promise<boolean>
}

export interface HermesVoicePipelineDeps {
  stt?: VoiceSttEngine
  tts?: VoiceTtsEngine
  live?: VoiceLiveEngine
  wakeWord?: VoiceWakeWordEngine
  transcode?: (input: { sourcePath: string; targetExt: string }) => Promise<{ path: string }>
  nowMs?: () => number
}

export type VoiceEngineRefusal = { ok: false; code: "voice_engine_missing"; missingEngine: string; error: string }

function engineRefusal(depName: string, engineKind: string): VoiceEngineRefusal {
  return {
    ok: false,
    code: "voice_engine_missing",
    missingEngine: depName,
    error: `voice_engine_missing: ${engineKind} requires injected engine dep '${depName}'; none was provided`,
  }
}

// ---------------------------------------------------------------------------
// HJ: mime/ext union table + per-platform overrides (V01)
// ---------------------------------------------------------------------------

export const AUDIO_MIME_TO_EXT: Record<string, string> = {
  "audio/ogg": ".ogg",
  "audio/opus": ".opus",
  "audio/mpeg": ".mp3",
  "audio/mp4": ".m4a",
  "audio/x-m4a": ".m4a",
  "audio/wav": ".wav",
  "audio/x-wav": ".wav",
  "audio/webm": ".webm",
  "audio/aac": ".aac",
  "audio/flac": ".flac",
  "audio/amr": ".amr",
}

export const IMAGE_MIME_TO_EXT: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/gif": ".gif",
  "image/webp": ".webp",
  "image/bmp": ".bmp",
  "image/heic": ".heic",
  "image/avif": ".avif",
}

const PLATFORM_EXT_OVERRIDES: Record<string, Record<string, string>> = {
  whatsapp: { "audio/ogg": ".ogg" },
  whatsapp_cloud: { "audio/ogg": ".ogg" },
  bluebubbles: { "image/heic": ".jpg" },
}

export function audioExtForMime(platform: string, mimeType: string): string {
  const override = PLATFORM_EXT_OVERRIDES[platform]?.[mimeType]
  if (override !== undefined) return override
  return AUDIO_MIME_TO_EXT[mimeType] ?? ".bin"
}

export function imageExtForMime(platform: string, mimeType: string): string {
  const override = PLATFORM_EXT_OVERRIDES[platform]?.[mimeType]
  if (override !== undefined) return override
  return IMAGE_MIME_TO_EXT[mimeType] ?? ".bin"
}

// ---------------------------------------------------------------------------
// Image sniff gate (V02): magic bytes incl. ISO-BMFF ftyp box check
// ---------------------------------------------------------------------------

export function looksLikeImage(bytes: Uint8Array): boolean {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return true
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return true
  const head = (start: number, length: number): string => String.fromCharCode(...bytes.slice(start, start + length))
  if (bytes.length >= 6 && head(0, 6) === "GIF87a") return true
  if (bytes.length >= 6 && head(0, 6) === "GIF89a") return true
  if (bytes.length >= 2 && head(0, 2) === "BM") return true
  if (bytes.length >= 12 && head(0, 4) === "RIFF" && head(8, 4) === "WEBP") return true
  if (bytes.length >= 16 && head(4, 4) === "ftyp") {
    const boxSize = (bytes[0]! << 24) | (bytes[1]! << 16) | (bytes[2]! << 8) | bytes[3]!
    if (boxSize < 16 || boxSize > bytes.length) return false
    const brand = head(8, 4)
    return brand === "heic" || brand === "heix" || brand === "hevc" || brand === "mif1" || brand === "avif" || brand === "avis"
  }
  return false
}

// ---------------------------------------------------------------------------
// Audio chunk framing (V04 edges): ordered frames with gap detection
// ---------------------------------------------------------------------------

export interface VoiceAudioChunk {
  seq: number
  ptsMs: number
  bytesBase64: string
}

export interface VoiceFrame {
  seq: number
  ptsMs: number
  bytesBase64: string
}

export function frameAudioChunks(chunks: readonly VoiceAudioChunk[]): { frames: VoiceFrame[]; gaps: number[] } {
  const sorted = [...chunks].sort((a, b) => a.seq - b.seq)
  const gaps: number[] = []
  for (let i = 1; i < sorted.length; i += 1) {
    if (sorted[i]!.seq !== sorted[i - 1]!.seq + 1) gaps.push(sorted[i - 1]!.seq + 1)
  }
  return { frames: sorted.map((c) => ({ seq: c.seq, ptsMs: c.ptsMs, bytesBase64: c.bytesBase64 })), gaps }
}

// ---------------------------------------------------------------------------
// Silence/timeout state machine (V08/V04): pure tick over injected clock
// ---------------------------------------------------------------------------

export type VoiceSessionState = "idle" | "listening" | "processing" | "speaking" | "ended"

export interface VoiceSessionTickInput {
  nowMs: number
  lastSpeechMs: number | null
  silenceTimeoutMs: number
  hardTimeoutMs: number
  startedAtMs: number
}

export type VoiceSessionAction = "none" | "stop_recording" | "end_session"

export class VoiceSessionMachine {
  state: VoiceSessionState = "idle"
  private startedAtMs: number | null = null
  begin(nowMs: number): void {
    this.state = "listening"
    this.startedAtMs = nowMs
  }
  onSpeech(nowMs: number): void {
    if (this.state === "listening") this.lastSpeechMs = nowMs
  }
  private lastSpeechMs: number | null = null
  markProcessing(): void {
    if (this.state === "listening") this.state = "processing"
  }
  markSpeaking(): void {
    if (this.state === "processing") this.state = "speaking"
  }
  /** One tick: silence past the threshold stops recording; the hard cap ends the session. */
  tick(input: VoiceSessionTickInput): VoiceSessionAction {
    if (this.state !== "listening" && this.state !== "speaking") return "none"
    const anchor = input.startedAtMs
    if (input.nowMs - anchor > input.hardTimeoutMs) {
      this.state = "ended"
      return "end_session"
    }
    if (this.state === "listening" && input.lastSpeechMs !== null && input.nowMs - input.lastSpeechMs > input.silenceTimeoutMs) {
      this.state = "processing"
      return "stop_recording"
    }
    return "none"
  }
  end(): void {
    this.state = "ended"
  }
  get startedAt(): number | null {
    return this.startedAtMs
  }
  get lastSpeechAt(): number | null {
    return this.lastSpeechMs
  }
}

// ---------------------------------------------------------------------------
// Inbound voice-note handling (V01) + image cache gate (V02)
// ---------------------------------------------------------------------------

export interface CachedAudioRef {
  mimeType: string
  ext: string
  fileName: string
}

export function cacheAudioFromBytes(platform: string, mimeType: string, fileName: string): CachedAudioRef {
  const ext = audioExtForMime(platform, mimeType)
  const safeName = fileName.replace(/[^A-Za-z0-9._-]+/g, "_") || `voice${ext}`
  return { mimeType, ext, fileName: safeName.endsWith(ext) ? safeName : `${safeName.replace(/\.[A-Za-z0-9]+$/, "")}${ext}` }
}

export function admitImageBytes(bytes: Uint8Array): boolean {
  return looksLikeImage(bytes)
}

/** Transcript event normalization into the pipeline (V01 -> M10). */
export function transcriptToInboundEvent(
  base: NormalizedInbound,
  transcript: { text: string; language?: string },
): NormalizedInbound {
  return { ...base, type: "text", text: transcript.text, media: base.media }
}

export async function prepareVoiceInbound(
  event: NormalizedInbound,
  deps: HermesVoicePipelineDeps,
): Promise<NormalizedInbound | VoiceEngineRefusal> {
  const isVoice = event.type === "voice" || event.type === "audio"
  if (!isVoice) return event
  if (deps.stt === undefined) return engineRefusal(VOICE_STT_DEP, "voice-note transcription")
  const media = event.media[0]
  const transcript = await deps.stt.transcribe({
    path: media?.path,
    bytesBase64: media?.url !== undefined ? undefined : undefined,
    mimeType: media?.mimeType ?? "audio/ogg",
    fileName: media?.fileName,
  })
  return transcriptToInboundEvent(event, transcript)
}

// ---------------------------------------------------------------------------
// Post-handler auto-TTS (V03) + streaming TTS (V04)
// ---------------------------------------------------------------------------

export async function maybeAutoTtsReply(input: {
  wasVoiceNote: boolean
  replyText: string
  deps: HermesVoicePipelineDeps
}): Promise<{ audioRef: string; format: AudioFormat } | VoiceEngineRefusal | null> {
  if (!input.wasVoiceNote) return null
  if (input.deps.tts === undefined) return engineRefusal(VOICE_TTS_DEP, "auto-TTS voice reply")
  const safeText = redactGatewayEgress(input.replyText)
  return input.deps.tts.synthesize(safeText, DEFAULT_AUDIO_FORMAT)
}

export class StreamingTtsSession {
  private readonly chunks: string[] = []
  private finished = false
  constructor(private readonly deps: HermesVoicePipelineDeps) {}
  write(textChunk: string): void {
    if (!this.finished && textChunk !== "") this.chunks.push(textChunk)
  }
  async finish(): Promise<Array<{ audioRef: string; format: AudioFormat }> | VoiceEngineRefusal> {
    if (this.deps.tts === undefined) return engineRefusal(VOICE_TTS_DEP, "streaming TTS")
    this.finished = true
    const out: Array<{ audioRef: string; format: AudioFormat }> = []
    for (const chunk of this.chunks) {
      out.push(await this.deps.tts.synthesize(redactGatewayEgress(chunk), DEFAULT_AUDIO_FORMAT))
    }
    return out
  }
}

// ---------------------------------------------------------------------------
// Outbound voice delivery rules (V05) + media policy (V06) + kanban roots (V07)
// ---------------------------------------------------------------------------

export type VoiceDeliveryPlan =
  | { ok: true; sendAs: "audio" | "voice"; ext: string }
  | { ok: false; code: string; missingEngine?: string; error: string }

export function partitionVoiceForPlatform(platform: string, ext: string): VoiceDeliveryPlan {
  const normalized = ext.startsWith(".") ? ext.toLowerCase() : `.${ext.toLowerCase()}`
  if (platform === "telegram") {
    if (normalized === ".mp3" || normalized === ".m4a") return { ok: true, sendAs: "audio", ext: normalized }
    if (normalized === ".ogg" || normalized === ".opus") return { ok: true, sendAs: "voice", ext: normalized }
    return { ok: false, code: "voice_transcode_required", error: `voice_transcode_required: Telegram voice delivery needs mp3/m4a audio or ogg/opus voice; '${normalized}' must transcode to Ogg/Opus first` }
  }
  return { ok: true, sendAs: "voice", ext: normalized }
}

export async function planVoiceDelivery(
  platform: string,
  sourcePath: string,
  deps: HermesVoicePipelineDeps,
): Promise<VoiceDeliveryPlan & { path?: string }> {
  const ext = sourcePath.slice(sourcePath.lastIndexOf(".")).toLowerCase()
  const plan = partitionVoiceForPlatform(platform, ext)
  if (plan.ok) return { ...plan, path: sourcePath }
  if (deps.transcode === undefined) {
    return { ok: false, code: "voice_engine_missing", missingEngine: VOICE_TRANSCODE_DEP, error: `voice_engine_missing: outbound voice transcode requires injected engine dep '${VOICE_TRANSCODE_DEP}'; none was provided` }
  }
  const transcoded = await deps.transcode({ sourcePath, targetExt: ".ogg" })
  return { ok: true, sendAs: "voice", ext: ".ogg", path: transcoded.path }
}

export interface MediaDeliveryPolicy {
  allowDirs: readonly string[]
  strict: boolean
  maxAgeMs: number
}

export interface MediaFileMeta {
  path: string
  isFile: boolean
  ageMs: number
  remote?: boolean
}

export type MediaPolicyVerdict =
  | { ok: true; action: "deliver_local" | "fetch_remote" }
  | { ok: false; code: string; error: string }

/** Local delivery policy (V06): strict mode fetches nothing; remote paths fetch only outside strict. */
export function checkMediaDeliveryPolicy(meta: MediaFileMeta, policy: MediaDeliveryPolicy): MediaPolicyVerdict {
  if (policy.strict) {
    if (meta.remote === true) return { ok: false, code: "media_strict_remote_refused", error: "media_strict_remote_refused: strict media policy fetches nothing from remote environments" }
    if (!meta.isFile) return { ok: false, code: "media_not_file", error: "media_not_file: delivery path is not a regular file" }
    return { ok: true, action: "deliver_local" }
  }
  if (meta.remote === true) return { ok: true, action: "fetch_remote" }
  if (!meta.isFile) return { ok: false, code: "media_not_file", error: "media_not_file: delivery path is not a regular file" }
  const allowed = policy.allowDirs.some((dir) => meta.path === dir || meta.path.startsWith(`${dir.replace(/\/$/, "")}/`))
  if (!allowed) return { ok: false, code: "media_dir_not_allowed", error: "media_dir_not_allowed: delivery path is outside the allow dirs" }
  if (meta.ageMs > policy.maxAgeMs) return { ok: false, code: "media_too_old", error: "media_too_old: delivery path exceeds the recency bound" }
  return { ok: true, action: "deliver_local" }
}

/** Kanban media roots exposed to adapters for attachment resolution (V07, S4 boundary). */
export function kanbanAttachmentRoots(boardDbPaths: readonly string[]): string[] {
  const roots = new Set<string>()
  for (const dbPath of boardDbPaths) {
    const dir = dbPath.slice(0, dbPath.lastIndexOf("/"))
    if (dir !== "") roots.add(dir)
  }
  return [...roots]
}

// ---------------------------------------------------------------------------
// Realtime voice calls lane (V08)
// ---------------------------------------------------------------------------

export async function startLiveVoiceCall(
  input: { sessionId: string; format?: AudioFormat },
  deps: HermesVoicePipelineDeps,
): Promise<{ callId: string; format: AudioFormat } | VoiceEngineRefusal> {
  if (deps.live === undefined) return engineRefusal(VOICE_LIVE_DEP, "realtime voice calls")
  const format = input.format ?? DEFAULT_AUDIO_FORMAT
  const started = await deps.live.startCall({ sessionKey: input.sessionId, format })
  return { callId: started.callId, format }
}

export async function detectWakeWord(audio: VoiceAudioInput, deps: HermesVoicePipelineDeps): Promise<boolean | VoiceEngineRefusal> {
  if (deps.wakeWord === undefined) return engineRefusal(VOICE_WAKE_DEP, "wake-word detection")
  return deps.wakeWord.detectsWakeWord(audio)
}

/** Outbound voice-note payload for a platform (V05 render edge). */
export function renderVoiceOutbound(platform: string, input: { chatId: string; audioRef: string; caption?: string }): NormalizedOutbound {
  return { platform, chatId: input.chatId, text: input.caption ?? "", media: [{ kind: "voice", path: input.audioRef }] }
}

// ---------------------------------------------------------------------------
// MicroFeature
// ---------------------------------------------------------------------------

export interface HermesVoicePipelineService {
  prepareInbound: typeof prepareVoiceInbound
  maybeAutoTts: typeof maybeAutoTtsReply
  streamingSession: (deps: HermesVoicePipelineDeps) => StreamingTtsSession
  machine: VoiceSessionMachine
  partition: typeof partitionVoiceForPlatform
  planDelivery: typeof planVoiceDelivery
  checkMediaPolicy: typeof checkMediaDeliveryPolicy
  looksLikeImage: typeof looksLikeImage
}

export function createHermesVoicePipelineFeature(deps: HermesVoicePipelineDeps = {}): MicroFeature<Record<string, unknown>> {
  return defineFeature<Record<string, unknown>>({
    name: "hermes-voice-pipeline",
    apiVersion: 1,
    provides: ["hermes-voice-pipeline"],
    configSchema: { parse: (input: unknown) => (input !== null && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>) : {}) },
    init(ctx: FeatureContext<Record<string, unknown>>) {
      const service: HermesVoicePipelineService = {
        prepareInbound: (event) => prepareVoiceInbound(event, deps),
        maybeAutoTts: (input) => maybeAutoTtsReply({ ...input, deps }),
        streamingSession: (d) => new StreamingTtsSession(d),
        machine: new VoiceSessionMachine(),
        partition: partitionVoiceForPlatform,
        planDelivery: (platform, path) => planVoiceDelivery(platform, path, deps),
        checkMediaPolicy: checkMediaDeliveryPolicy,
        looksLikeImage,
      }
      ctx.services.set("hermes-voice-pipeline", service)
      ctx.log("hermes-voice-pipeline ready", {})
      return {}
    },
  })
}
