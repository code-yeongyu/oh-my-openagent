import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { defineFeature, type FeatureContext, type MicroFeature, type StoragePort } from "../kernel/micro-feature.ts"

export type UlwLoopStatus = "in_progress" | "complete"
export interface UlwLoopCheckpointEntry {
  ts: string
  note: string
  evidence?: string
  // Additive kind marker: steer entries carry kind:"steer"; entries persisted
  // before this field existed (and plain checkpoints) have no kind and are
  // treated as checkpoints on load.
  kind?: "checkpoint" | "steer"
  // Epoch ms set only after the entry was folded into an admitted prompt.
  deliveredAt?: number
}

// Steer delivery caps (admission-time consumer below): at most this many
// queued steer notes fold into one admitted prompt, oldest first; the rest
// stay queued for the next admission. Each note is truncated to
// ULW_STEER_MAX_NOTE_CHARS at delivery time (the persisted note is kept
// whole) with a trailing marker so the model knows text was cut.
export const ULW_STEER_MAX_PER_ADMISSION = 3
export const ULW_STEER_MAX_NOTE_CHARS = 500
export interface UlwLoopState {
  objective: string
  status: UlwLoopStatus
  checkpoints: UlwLoopCheckpointEntry[]
  updatedAt: string
  degraded?: boolean
}

export const ULW_LOOP_SERVICE_KEY = "ulw-loop"

export interface UlwLoopStartInput {
  projectDir: string
  sessionID?: string
  objective: string
  storage?: StoragePort
}

export interface UlwLoopService {
  start(input: { objective: string; sessionID?: string; projectDir?: string }): Promise<UlwLoopState>
  load(input?: { sessionID?: string; projectDir?: string }): Promise<UlwLoopState | undefined>
  save(input: { state: UlwLoopState; sessionID?: string; projectDir?: string }): Promise<UlwLoopState>
  checkpointPath(input?: { sessionID?: string; projectDir?: string }): string
  storageKey(sessionID?: string): string
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v)
}
function str(v: unknown): string | undefined {
  return typeof v === "string" && v.length > 0 ? v : undefined
}
export function sanitizeUlwLoopSession(id: string): string {
  const clean = id.replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^\.+/, "")
  return clean === "" || clean === "." || clean === ".." ? "default" : clean
}
export function ulwLoopStorageKey(sessionID?: string): string {
  return `ulw-loop:${sanitizeUlwLoopSession(sessionID ?? "default")}`
}
export function ulwLoopCheckpointPath(projectDir: string, sessionID?: string): string {
  return join(projectDir, ".omo", "ulw-loop", sanitizeUlwLoopSession(sessionID ?? "default"), "checkpoint.json")
}
function parseState(v: unknown): UlwLoopState | undefined {
  if (!isRecord(v) || typeof v["objective"] !== "string" || typeof v["status"] !== "string") return undefined
  if (!Array.isArray(v["checkpoints"])) return undefined
  const checkpoints: UlwLoopCheckpointEntry[] = []
  for (const item of v["checkpoints"]) {
    if (!isRecord(item) || typeof item["ts"] !== "string" || typeof item["note"] !== "string") continue
    // Backward compatible: kind-less legacy entries parse as checkpoints;
    // only an explicit kind:"steer" marks a deliverable steering note.
    const kind = item["kind"] === "steer" ? "steer" : item["kind"] === "checkpoint" ? "checkpoint" : undefined
    const deliveredAt = typeof item["deliveredAt"] === "number" && Number.isFinite(item["deliveredAt"]) ? item["deliveredAt"] : undefined
    checkpoints.push({
      ts: item["ts"],
      note: item["note"],
      ...(str(item["evidence"]) ? { evidence: str(item["evidence"]) } : {}),
      ...(kind ? { kind } : {}),
      ...(deliveredAt !== undefined ? { deliveredAt } : {}),
    })
  }
  return {
    objective: v["objective"],
    status: v["status"] === "complete" ? "complete" : "in_progress",
    checkpoints,
    updatedAt: str(v["updatedAt"]) ?? "",
    ...(v["degraded"] === true ? { degraded: true } : {}),
  }
}
function cloneState(state: UlwLoopState): UlwLoopState {
  return { ...state, checkpoints: state.checkpoints.map((c) => ({ ...c })) }
}

// Shared checkpoint store: the canonical copy is the checkpoint.json file
// (<projectDir>/.omo/ulw-loop/<sessionID>/checkpoint.json). When a storage
// port is supplied, every save also mirrors the state under the shared
// ulw-loop:<sessionID> storage key, and load falls back to that mirror when
// the file is missing. ulw-loop and ulw-execute both go through these helpers
// (or the registered "ulw-loop" service built from them), so ulw_execute
// really starts the same loop that ulw_loop status/checkpoint then read.
export async function loadUlwLoopState(projectDir: string, sessionID?: string, storage?: StoragePort): Promise<UlwLoopState | undefined> {
  const sid = sanitizeUlwLoopSession(sessionID ?? "default")
  try {
    const raw = await readFile(ulwLoopCheckpointPath(projectDir, sid), "utf8")
    const parsed: unknown = JSON.parse(raw)
    const state = parseState(parsed)
    if (state) return state
  } catch {
    // fall through to the storage mirror below
  }
  if (storage && typeof storage.get === "function") {
    try {
      return parseState(await storage.get(ulwLoopStorageKey(sid)))
    } catch {
      return undefined
    }
  }
  return undefined
}

export async function saveUlwLoopState(projectDir: string, sessionID: string | undefined, state: UlwLoopState, storage?: StoragePort): Promise<UlwLoopState> {
  const sid = sanitizeUlwLoopSession(sessionID ?? "default")
  const filePath = ulwLoopCheckpointPath(projectDir, sid)
  await mkdir(dirname(filePath), { recursive: true })
  const tmp = `${filePath}.tmp`
  await writeFile(tmp, `${JSON.stringify(state, null, 2)}\n`, "utf8")
  await rename(tmp, filePath)
  if (storage && typeof storage.set === "function") {
    try {
      await storage.set(ulwLoopStorageKey(sid), cloneState(state))
    } catch {
      // Best-effort mirror only: the checkpoint file above is canonical.
    }
  }
  return state
}

export async function startUlwLoop(input: UlwLoopStartInput): Promise<UlwLoopState> {
  const objective = str(input.objective)
  if (!objective) throw new Error("objective is required")
  const state: UlwLoopState = { objective, status: "in_progress", checkpoints: [], updatedAt: new Date().toISOString() }
  return saveUlwLoopState(input.projectDir, input.sessionID ?? "default", state, input.storage)
}

export function createUlwLoopService(ctx: Pick<FeatureContext, "location" | "paths" | "storage">): UlwLoopService {
  const resolveProjectDir = (projectDir?: string): string => {
    if (projectDir) return projectDir
    const fromPaths = ctx.paths?.projectDir
    if (fromPaths) return fromPaths
    const fromLocation = ctx.location?.directory
    return fromLocation && fromLocation.length > 0 ? fromLocation : process.cwd()
  }
  const storage = ctx.storage
  return {
    start: async ({ objective, sessionID, projectDir }) =>
      startUlwLoop({ projectDir: resolveProjectDir(projectDir), sessionID: sessionID ?? "default", objective, storage }),
    load: async ({ sessionID, projectDir } = {}) =>
      loadUlwLoopState(resolveProjectDir(projectDir), sessionID ?? "default", storage),
    save: async ({ state, sessionID, projectDir }) =>
      saveUlwLoopState(resolveProjectDir(projectDir), sessionID ?? "default", state, storage),
    checkpointPath: ({ sessionID, projectDir } = {}) =>
      ulwLoopCheckpointPath(resolveProjectDir(projectDir), sessionID ?? "default"),
    storageKey: (sessionID) => ulwLoopStorageKey(sessionID ?? "default"),
  }
}

// Admission-time steer delivery, mirroring the keyword-modes fold-in
// pattern: delivery MUTATES the admitted prompt's parts array (V1
// chat.message output.message.parts; the V2 bridge aliases output.parts to
// the same array and folds appended parts into prompt.text). A PromptGate
// dispatch issued during admission is silently dropped by the host, so it
// is deliberately NOT used here, and there is no gate fallback when no
// mutable parts array exists: the notes simply stay queued.
function mutableAdmissionParts(args: unknown[]): Array<Record<string, unknown>> | undefined {
  const input = isRecord(args[0]) ? args[0] : {}
  const output = isRecord(args[1]) ? args[1] : {}
  const candidates: unknown[] = [
    isRecord(output["message"]) ? output["message"]["parts"] : undefined,
    output["parts"],
    isRecord(input["message"]) ? input["message"]["parts"] : undefined,
    input["parts"],
  ]
  for (const candidate of candidates) {
    if (Array.isArray(candidate)) return candidate as Array<Record<string, unknown>>
  }
  return undefined
}

function truncateSteerNote(note: string): string {
  return note.length > ULW_STEER_MAX_NOTE_CHARS ? `${note.slice(0, ULW_STEER_MAX_NOTE_CHARS)}... [truncated]` : note
}

export function createUlwLoopFeature(): MicroFeature {
  return defineFeature({
    name: "ulw-loop",
    apiVersion: 1,
    provides: ["ulw-loop"],
    claims: { tools: ["ulw_loop"] },
    init(ctx: FeatureContext) {
      const svc = createUlwLoopService(ctx)
      if (ctx.services) ctx.services.set(ULW_LOOP_SERVICE_KEY, svc)
      const execute = async (args: Record<string, unknown>, toolCtx?: { sessionID?: string }): Promise<unknown> => {
        const action = str(args["action"]) ?? ""
        const sessionRaw = str(args["sessionID"]) ?? str(args["sessionId"]) ?? toolCtx?.sessionID ?? "default"
        const sessionID = sanitizeUlwLoopSession(sessionRaw)
        const projectDir = str(args["projectDir"])
        const where = { sessionID, ...(projectDir ? { projectDir } : {}) }
        const notFound = (): Record<string, unknown> => ({ error: "ulw-loop not found", sessionID })
        if (action === "start") {
          const objective = str(args["objective"]) ?? str(args["goal"])
          if (!objective) return { error: "objective is required", sessionID }
          return svc.start({ objective, ...where })
        }
        if (action === "status") {
          const state = await svc.load(where)
          return state ?? notFound()
        }
        if (action === "checkpoint" || action === "steer") {
          const state = await svc.load(where)
          if (!state) return notFound()
          if (state.status === "complete") return { error: "ulw-loop already complete", sessionID }
          const note =
            str(args["note"]) ??
            (action === "steer" ? (str(args["steering"]) ?? str(args["guide"])) : undefined) ??
            str(args["message"])
          if (!note) return { error: "note is required", sessionID }
          const ts = new Date().toISOString()
          const evidence = str(args["evidence"])
          state.checkpoints.push({
            ts,
            note,
            ...(evidence ? { evidence } : {}),
            // Steer entries are distinguishable from plain checkpoints and
            // start undelivered (no deliveredAt) until the admission hook
            // folds them into a later prompt.
            ...(action === "steer" ? { kind: "steer" as const } : {}),
          })
          // D13 steer->followUp: steering a running loop cannot rewrite its turn in place;
          // the note rides the next follow-up, so the loop is flagged degraded meanwhile.
          // degraded lifecycle is unchanged by delivery below: it stays set
          // until the loop completes (complete() behavior preserved as-is).
          if (action === "steer" && state.status === "in_progress") state.degraded = true
          state.updatedAt = ts
          await svc.save({ state, ...where })
          return state
        }
        if (action === "complete") {
          const state = await svc.load(where)
          if (!state) return notFound()
          if (state.checkpoints.length === 0) return { error: "cannot complete without a checkpoint", sessionID }
          state.status = "complete"
          state.updatedAt = new Date().toISOString()
          await svc.save({ state, ...where })
          return state
        }
        return { error: `unknown action: ${action || "(missing)"}` }
      }
      // Consumer for queued steers: on each prompt admission for a session
      // with an in-progress loop, fold up to ULW_STEER_MAX_PER_ADMISSION
      // oldest undelivered steer notes into the admitted prompt parts, then
      // mark exactly those delivered (deliveredAt) and persist. Take-once:
      // deliveredAt is set only after the fold-in push succeeds, and a
      // completed loop never delivers (undelivered steers stay queued).
      const deliverSteerNotes = async (...args: unknown[]): Promise<void> => {
        const input = isRecord(args[0]) ? args[0] : {}
        const output = isRecord(args[1]) ? args[1] : {}
        const message = isRecord(output["message"]) ? output["message"] : isRecord(input["message"]) ? input["message"] : {}
        const role = typeof message["role"] === "string" ? message["role"] : undefined
        if (role && role !== "user") return
        const rawSessionID =
          str(input["sessionID"]) ?? str(output["sessionID"]) ?? str(message["sessionID"]) ?? str(input["sessionId"]) ?? str(output["sessionId"])
        if (!rawSessionID) return
        const sessionID = sanitizeUlwLoopSession(rawSessionID)
        let state: UlwLoopState | undefined
        try {
          state = await svc.load({ sessionID })
        } catch (err) {
          ctx.log("ulw-loop: steer delivery load failed; admission continues without folded notes", {
            sessionID,
            error: err instanceof Error ? err.message : String(err),
          })
          return
        }
        if (!state || state.status === "complete") return
        const batch = state.checkpoints
          .filter((entry) => entry.kind === "steer" && entry.deliveredAt === undefined)
          .slice(0, ULW_STEER_MAX_PER_ADMISSION)
        if (batch.length === 0) return
        const parts = mutableAdmissionParts(args)
        if (!parts) return
        const lines = batch.map((entry) => `- ${truncateSteerNote(entry.note)}`)
        parts.push({ type: "text", text: `[ulw-loop steer] Steering note(s) queued for this loop:\n${lines.join("\n")}`, synthetic: true })
        const now = Date.now()
        for (const entry of batch) entry.deliveredAt = now
        state.updatedAt = new Date(now).toISOString()
        try {
          await svc.save({ state, sessionID })
        } catch (err) {
          // The notes already folded into this admission; the deliveredAt
          // marks could not persist, so they may fold once more next time.
          ctx.log("ulw-loop: steer delivery mark failed to persist", {
            sessionID,
            error: err instanceof Error ? err.message : String(err),
          })
        }
      }
      return {
        hooks: [{ slot: "prompt.admission", mode: "open", handler: deliverSteerNotes }],
        tools: {
          ulw_loop: {
            description:
              "Ultrawork loop tool. Actions: start|status|checkpoint|complete|steer. Persists <projectDir>/.omo/ulw-loop/<sessionID>/checkpoint.json {objective,status,checkpoints:[{ts,note,evidence?,kind?,deliveredAt?}],updatedAt} (mirrored to storage key ulw-loop:<sessionID>). start creates an in_progress loop; checkpoint appends evidence; complete requires at least 1 checkpoint. steer appends a steering note (kind:\"steer\", undelivered) for follow-up delivery (D13 steer->followUp): steering a running loop is degraded and flags degraded:true until it completes. Queued steers are folded into the next admitted prompt for the session (prompt.admission, up to 3 oldest first, each truncated to 500 chars) and then marked deliveredAt (epoch ms, take-once); kind-less legacy entries parse as plain checkpoints and are never delivered as steers. ulw_execute starts the same store via the shared ulw-loop service/helpers.",
            args: {
              action: { type: "string" },
              objective: { type: "string" },
              note: { type: "string" },
              evidence: { type: "string" },
              sessionID: { type: "string" },
            },
            execute,
          },
        },
      }
    },
  })
}
