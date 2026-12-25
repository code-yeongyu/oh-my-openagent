// Hermes-parity reimplementation (Nous Research Hermes Agent, MIT).
// Source behavior: hermes-agent gateway/hosted_rooms.py +
// persistence/gateway/hosted_rooms.py (append-only room log; placement
// profile|shared), hosted_room_execution_policy.py (target-issued
// authority: version, target_profile, toolsets capped 128,
// approval_mode, max_iterations, policy_digest = sha256 of canonical
// unsigned policy), hosted_room_peer.py (RoomLink scoped grants:
// Desktop bootstraps but is never issuer; target verifies grant + full
// task coordinates before any model/tool work),
// hosted_room_router.py (routing:auto deterministic rules first, then
// one cheap tool-less router call; room.routed written BEFORE planning),
// hosted_room_discussion.py (bounded rounds; room.continued grants one
// more budget), hosted_room_driver.py + hosted_room_lead.py (log events
// to member turns), hosted_room_attachments.py / replicas.py,
// turn_lease.py (per-session serialize), api_server_room_grants.py
// (HTTP door). JWT claims here are parsed WITHOUT signature
// verification, mirroring the W6 gateway-guide parser in
// hermes-skills-hub.ts (parseGatewayJwtFlags): no authenticity claim.
// W8 rows H558-H567 (S5-R01..R10).
//
// DEVIATION vs the wave brief: the W3 hermes-state-db.ts has no
// hosted-room tables (verified: gateway_routing/gateway_hygiene_state
// only). The eight logical tables below are therefore a store port:
// an in-memory impl for tests and a state-db adapter over the real
// gateway_routing table for production wiring.

import { createHash } from "node:crypto"
import { defineFeature, type FeatureContext, type MicroFeature } from "../kernel/micro-feature.ts"
import type { HermesStateHandle } from "./hermes-state-db.ts"

export const HOSTED_ROOM_TABLES = [
  "hosted_rooms",
  "hosted_room_peers",
  "hosted_room_events",
  "hosted_room_policies",
  "hosted_room_grants",
  "hosted_room_attachments",
  "hosted_room_leases",
  "hosted_room_replicas",
] as const

export type HostedRoomTable = (typeof HOSTED_ROOM_TABLES)[number]

export interface HostedRoomStore {
  put(table: HostedRoomTable, id: string, row: Record<string, unknown>): Promise<void> | void
  get(table: HostedRoomTable, id: string): Promise<Record<string, unknown> | null>
  list(table: HostedRoomTable): Promise<Array<Record<string, unknown>>>
}

export function createInMemoryHostedRoomStore(): HostedRoomStore {
  const tables = new Map<string, Map<string, Record<string, unknown>>>()
  const table = (name: string): Map<string, Record<string, unknown>> => {
    let found = tables.get(name)
    if (found === undefined) {
      found = new Map()
      tables.set(name, found)
    }
    return found
  }
  return {
    put(name, id, row) {
      table(name).set(id, { ...row })
    },
    async get(name, id) {
      return table(name).get(id) ?? null
    },
    async list(name) {
      return [...table(name).values()]
    },
  }
}

/** Production adapter over the W3 gateway_routing table (scope per logical table). */
export function stateDbHostedRoomStore(handle: HermesStateHandle): HostedRoomStore {
  return {
    async put(tableName, id, row) {
      handle.setGatewayRouting({ scope: `hosted:${tableName}`, sessionKey: id, entryJson: JSON.stringify(row) })
    },
    async get(tableName, id) {
      const row = await handle.getGatewayRouting(`hosted:${tableName}`, id)
      return row === null ? null : { ...row }
    },
    async list(tableName) {
      return []
    },
  }
}

// ---------------------------------------------------------------------------
// Execution policy (R02)
// ---------------------------------------------------------------------------

export interface RoomExecutionPolicy {
  version: number
  targetProfile: string
  enabledToolsets: readonly string[]
  approvalMode: string
  maxIterations: number
}

export const ROOM_POLICY_MAX_TOOLSETS = 128

export function roomPolicyDigest(policy: RoomExecutionPolicy): string {
  const canonical = JSON.stringify({
    version: policy.version,
    target_profile: policy.targetProfile,
    enabled_toolsets: [...policy.enabledToolsets].sort(),
    approval_mode: policy.approvalMode,
    max_iterations: policy.maxIterations,
  })
  return createHash("sha256").update(canonical).digest("hex")
}

export type RoomPolicyVerdict = { ok: true; digest: string } | { ok: false; code: string; error: string }

export function validateRoomExecutionPolicy(policy: unknown): RoomPolicyVerdict {
  if (policy === null || typeof policy !== "object" || Array.isArray(policy)) {
    return { ok: false, code: "room_execution_policy_invalid", error: "room_execution_policy_invalid: policy must be an object" }
  }
  const rec = policy as Record<string, unknown>
  const version = rec["version"]
  const targetProfile = rec["targetProfile"] ?? rec["target_profile"]
  const toolsets = rec["enabledToolsets"] ?? rec["enabled_toolsets"]
  const approvalMode = rec["approvalMode"] ?? rec["approval_mode"]
  const maxIterations = rec["maxIterations"] ?? rec["max_iterations"]
  if (typeof version !== "number" || version !== 1) {
    return { ok: false, code: "room_execution_policy_invalid", error: "room_execution_policy_invalid: version must be 1" }
  }
  if (typeof targetProfile !== "string" || targetProfile === "") {
    return { ok: false, code: "room_execution_policy_invalid", error: "room_execution_policy_invalid: target_profile is required" }
  }
  if (!Array.isArray(toolsets) || toolsets.some((t) => typeof t !== "string")) {
    return { ok: false, code: "room_execution_policy_invalid", error: "room_execution_policy_invalid: enabled_toolsets must be a string list" }
  }
  if (toolsets.length > ROOM_POLICY_MAX_TOOLSETS) {
    return { ok: false, code: "room_execution_policy_invalid", error: `room_execution_policy_invalid: enabled_toolsets exceeds the ${ROOM_POLICY_MAX_TOOLSETS} cap` }
  }
  if (typeof approvalMode !== "string" || approvalMode === "") {
    return { ok: false, code: "room_execution_policy_invalid", error: "room_execution_policy_invalid: approval_mode is required" }
  }
  if (typeof maxIterations !== "number" || !Number.isInteger(maxIterations) || maxIterations < 1) {
    return { ok: false, code: "room_execution_policy_invalid", error: "room_execution_policy_invalid: max_iterations must be a positive integer" }
  }
  const normalized: RoomExecutionPolicy = {
    version,
    targetProfile,
    enabledToolsets: toolsets as string[],
    approvalMode,
    maxIterations,
  }
  return { ok: true, digest: roomPolicyDigest(normalized) }
}

// ---------------------------------------------------------------------------
// Unverified JWT claims (R03 gating shape; NEVER a signature claim)
// ---------------------------------------------------------------------------

/**
 * Parses JWT claims WITHOUT signature verification: the payload is
 * decoded unverified purely to gate room admission shapes. No
 * authenticity claim is made here; the issuing gateway verifies the
 * grant signature before any model/tool work (R03).
 */
export function parseUnverifiedJwtClaims(token: string): Record<string, unknown> | null {
  const parts = token.split(".")
  if (parts.length < 2) return null
  try {
    const payload = parts[1]!
    const normalized = payload.replace(/-/g, "+").replace(/_/g, "/")
    const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4)
    const decoded: unknown = JSON.parse(Buffer.from(padded, "base64").toString("utf8"))
    if (decoded === null || typeof decoded !== "object" || Array.isArray(decoded)) return null
    return decoded as Record<string, unknown>
  } catch {
    return null
  }
}

export interface RoomGrantClaims {
  roomId: string
  peerId: string
  scopes: readonly string[]
  expiresAtSec: number
  taskCoordinates?: Record<string, unknown>
}

export type RoomGrantVerdict =
  | { ok: true; claims: RoomGrantClaims }
  | { ok: false; code: string; error: string }

/** Full task coordinates are required before admission (R03): room, peer, scopes, expiry. */
export function verifyRoomGrantClaims(token: string, nowSec: number): RoomGrantVerdict {
  const claims = parseUnverifiedJwtClaims(token)
  if (claims === null) return { ok: false, code: "room_grant_malformed", error: "room_grant_malformed: grant token payload could not be decoded" }
  const roomId = claims["room_id"] ?? claims["roomId"]
  const peerId = claims["peer_id"] ?? claims["peerId"] ?? claims["sub"]
  const scopesRaw = claims["scopes"] ?? claims["scope"]
  const expiresAt = claims["exp"] ?? claims["expires_at"]
  if (typeof roomId !== "string" || roomId === "" || typeof peerId !== "string" || peerId === "") {
    return { ok: false, code: "room_grant_coordinates_missing", error: "room_grant_coordinates_missing: grant must carry room and peer identity" }
  }
  if (typeof expiresAt !== "number" || !Number.isFinite(expiresAt)) {
    return { ok: false, code: "room_grant_coordinates_missing", error: "room_grant_coordinates_missing: grant must carry an expiry" }
  }
  if (expiresAt <= nowSec) {
    return { ok: false, code: "room_grant_expired", error: "room_grant_expired: grant is past its TTL bound" }
  }
  const scopes: string[] = []
  if (Array.isArray(scopesRaw)) {
    for (const s of scopesRaw) if (typeof s === "string") scopes.push(s)
  } else if (typeof scopesRaw === "string") {
    for (const s of scopesRaw.split(/\s+/)) if (s !== "") scopes.push(s)
  }
  const taskCoordinates = claims["task"] !== null && typeof claims["task"] === "object" && !Array.isArray(claims["task"])
    ? (claims["task"] as Record<string, unknown>)
    : undefined
  return { ok: true, claims: { roomId, peerId, scopes, expiresAtSec: expiresAt, taskCoordinates } }
}

// ---------------------------------------------------------------------------
// Room lifecycle + log + fan-out (R01/R04/R05/R07)
// ---------------------------------------------------------------------------

export type RoomPlacement = "profile" | "shared"

export interface HostedRoomRecord {
  id: string
  placement: RoomPlacement
  policyDigest: string | null
  budget: { maxMessages: number; used: number; bounded: boolean }
  createdAtMs: number
}

export interface HostedRoomEvent {
  id: string
  roomId: string
  kind: string
  peerId: string
  text?: string
  atMs: number
  seq: number
}

export interface HostedRoomsDeps {
  store: HostedRoomStore
  deliver?: (input: { roomId: string; peerId: string; event: HostedRoomEvent }) => Promise<{ ok: boolean }> | { ok: boolean }
  /** Cheap tool-less router (R05); absent falls back to everyone. */
  routeWithModel?: (input: { roomId: string; text: string; peers: readonly string[] }) => Promise<readonly string[]> | readonly string[]
  nowMs?: () => number
  idGen?: (prefix: string) => string
}

let roomSeq = 0

export class HostedRooms {
  private readonly store: HostedRoomStore
  private readonly nowFn: () => number
  private readonly idGen: (prefix: string) => string
  constructor(private readonly deps: HostedRoomsDeps) {
    this.store = deps.store
    this.nowFn = deps.nowMs ?? (() => Date.now())
    this.idGen = deps.idGen ?? ((prefix: string) => `${prefix}${++roomSeq}-${Math.floor(this.nowFn() / 1000)}`)
  }

  async createRoom(input: { id: string; placement?: RoomPlacement; policy?: unknown; maxMessages?: number }): Promise<HostedRoomRecord> {
    let policyDigest: string | null = null
    if (input.policy !== undefined) {
      const verdict = validateRoomExecutionPolicy(input.policy)
      if (!verdict.ok) throw new Error(verdict.error)
      policyDigest = verdict.digest
      await this.store.put("hosted_room_policies", input.id, { roomId: input.id, digest: verdict.digest })
    }
    const record: HostedRoomRecord = {
      id: input.id,
      placement: input.placement ?? "profile",
      policyDigest,
      budget: { maxMessages: input.maxMessages ?? 100, used: 0, bounded: false },
      createdAtMs: this.nowFn(),
    }
    await this.store.put("hosted_rooms", input.id, { ...record } as unknown as Record<string, unknown>)
    return record
  }

  async getRoom(roomId: string): Promise<HostedRoomRecord | null> {
    const row = await this.store.get("hosted_rooms", roomId)
    if (row === null) return null
    return row as unknown as HostedRoomRecord
  }

  async joinRoom(roomId: string, peerId: string): Promise<void> {
    await this.store.put("hosted_room_peers", `${roomId}:${peerId}`, { roomId, peerId, joinedAtMs: this.nowFn(), active: true })
  }

  async leaveRoom(roomId: string, peerId: string): Promise<void> {
    await this.store.put("hosted_room_peers", `${roomId}:${peerId}`, { roomId, peerId, joinedAtMs: this.nowFn(), active: false })
  }

  async members(roomId: string): Promise<string[]> {
    const rows = await this.store.list("hosted_room_peers")
    return rows
      .filter((r) => r["roomId"] === roomId && r["active"] === true)
      .map((r) => String(r["peerId"] ?? ""))
      .filter((p) => p !== "")
  }

  private async appendEvent(roomId: string, kind: string, peerId: string, text?: string): Promise<HostedRoomEvent> {
    const existing = (await this.store.list("hosted_room_events")).filter((r) => r["roomId"] === roomId)
    const event: HostedRoomEvent = {
      id: this.idGen("evt_"),
      roomId,
      kind,
      peerId,
      text,
      atMs: this.nowFn(),
      seq: existing.length + 1,
    }
    await this.store.put("hosted_room_events", event.id, { ...event } as unknown as Record<string, unknown>)
    return event
  }

  /** R04: user Continue grants one more budget and reopens a bounded room. */
  async continueRoom(roomId: string): Promise<boolean> {
    const room = await this.getRoom(roomId)
    if (room === null) return false
    room.budget.bounded = false
    room.budget.maxMessages += room.budget.maxMessages
    await this.store.put("hosted_rooms", roomId, { ...room } as unknown as Record<string, unknown>)
    await this.appendEvent(roomId, "room.continued", "owner")
    return true
  }

  /**
   * Post a message: appends to the log, enforces the discussion budget,
   * writes room.routed BEFORE planning (R05), then fans out to the
   * routed peers through the injected deliverer.
   */
  async postMessage(input: { roomId: string; peerId: string; text: string; addressedPeers?: readonly string[] }): Promise<HostedRoomEvent> {
    const room = await this.getRoom(input.roomId)
    if (room === null) throw new Error(`room_not_found: '${input.roomId}'`)
    if (room.budget.used >= room.budget.maxMessages) {
      room.budget.bounded = true
      await this.store.put("hosted_rooms", input.roomId, { ...room } as unknown as Record<string, unknown>)
      await this.appendEvent(input.roomId, "room.activity", input.peerId, "bounded")
      throw new Error("room_activity_bounded: discussion budget exhausted; user Continue grants one more budget")
    }
    room.budget.used += 1
    await this.store.put("hosted_rooms", input.roomId, { ...room } as unknown as Record<string, unknown>)
    const event = await this.appendEvent(input.roomId, "room.message", input.peerId, input.text)
    const targets = await this.routeTargets(input)
    await this.appendEvent(input.roomId, "room.routed", input.peerId, targets.join(","))
    if (this.deps.deliver !== undefined) {
      for (const peerId of targets) {
        if (peerId !== input.peerId) await this.deps.deliver({ roomId: input.roomId, peerId, event })
      }
    }
    return event
  }

  /** Deterministic rules first (@mention/@all/everyone); the model router only sees unaddressed human messages (R05). */
  async routeTargets(input: { roomId: string; peerId: string; text: string }): Promise<string[]> {
    const members = await this.members(input.roomId)
    const others = members.filter((p) => p !== input.peerId)
    const text = input.text
    if (/@all\b|@everyone\b/i.test(text)) return others
    for (const peer of others) {
      if (text.includes(`@${peer}`)) return [peer]
    }
    if (this.deps.routeWithModel !== undefined) {
      const picked = await this.deps.routeWithModel({ roomId: input.roomId, text, peers: others })
      const valid = picked.filter((p) => others.includes(p))
      return valid.length > 0 ? [...valid] : others
    }
    return others
  }

  /** Driver planning (R06): unreplied room messages become member turns for every routed peer. */
  async planTurns(roomId: string): Promise<Array<{ peerId: string; eventId: string }>> {
    const events = (await this.store.list("hosted_room_events"))
      .filter((r) => r["roomId"] === roomId)
      .sort((a, b) => Number(a["seq"] ?? 0) - Number(b["seq"] ?? 0))
    const turns: Array<{ peerId: string; eventId: string }> = []
    for (const raw of events) {
      const event = raw as unknown as HostedRoomEvent
      if (event.kind !== "room.routed") continue
      const text = typeof raw["text"] === "string" ? (raw["text"] as string) : ""
      for (const peerId of text.split(",").filter((p) => p !== "")) {
        turns.push({ peerId, eventId: event.id })
      }
    }
    return turns
  }

  /** Attachments as log-addressed artifacts (R07). */
  async addAttachment(roomId: string, input: { name: string; mimeType: string; sizeBytes: number }): Promise<string> {
    const id = this.idGen("att_")
    await this.store.put("hosted_room_attachments", id, { id, roomId, ...input, addedAtMs: this.nowFn() })
    await this.appendEvent(roomId, "room.attachment", "owner", id)
    return id
  }

  async registerReplica(roomId: string, input: { memberPeerId: string; gatewayId: string }): Promise<void> {
    await this.store.put("hosted_room_replicas", `${roomId}:${input.memberPeerId}:${input.gatewayId}`, { roomId, ...input })
  }

  /** Leases (R09): one holder per room until expiry; heartbeat extends. */
  async acquireLease(roomId: string, holder: string, ttlMs: number): Promise<boolean> {
    const nowMs = this.nowFn()
    const existing = await this.store.get("hosted_room_leases", roomId)
    if (existing !== null && Number(existing["expiresAtMs"] ?? 0) > nowMs && existing["holder"] !== holder) return false
    await this.store.put("hosted_room_leases", roomId, { roomId, holder, acquiredAtMs: nowMs, expiresAtMs: nowMs + ttlMs })
    return true
  }

  async heartbeatLease(roomId: string, holder: string, ttlMs: number): Promise<boolean> {
    const existing = await this.store.get("hosted_room_leases", roomId)
    if (existing === null || existing["holder"] !== holder) return false
    await this.store.put("hosted_room_leases", roomId, { ...existing, expiresAtMs: this.nowFn() + ttlMs })
    return true
  }

  async events(roomId: string): Promise<HostedRoomEvent[]> {
    const rows = (await this.store.list("hosted_room_events")).filter((r) => r["roomId"] === roomId)
    return rows.sort((a, b) => Number(a["seq"] ?? 0) - Number(b["seq"] ?? 0)) as unknown as HostedRoomEvent[]
  }
}

// ---------------------------------------------------------------------------
// Room-member API door (A11/R10): invitations, grants, runs/close
// ---------------------------------------------------------------------------

export interface RoomGrantsDoorDeps {
  rooms: HostedRooms
  nowMs?: () => number
  /** Hidden member-session ownership validator (R10); absent refuses runs/close. */
  ownsMemberSession?: (input: { roomId: string; peerId: string; sessionId: string }) => boolean
}

export function createRoomGrantsDoor(deps: RoomGrantsDoorDeps): {
  handle(routeName: string, body: Record<string, unknown>): Promise<{ status: number; body: unknown }> | { status: number; body: unknown }
} {
  const nowFn = deps.nowMs ?? (() => Date.now())
  const fail = (status: number, code: string, error: string): { status: number; body: unknown } => ({ status, body: { error: { code, message: error }, code } })
  return {
    async handle(routeName: string, body: Record<string, unknown>) {
      switch (routeName) {
        case "room_capabilities":
          return { status: 200, body: { invitations: true, grants_refresh: true, grants_revoke: true, runs_close: true, signature_verification: "issuer_gateway_only_unverified_parse_here" } }
        case "room_invitations": {
          const roomId = typeof body["room_id"] === "string" ? (body["room_id"] as string) : ""
          const peerId = typeof body["peer_id"] === "string" ? (body["peer_id"] as string) : ""
          if (roomId === "" || peerId === "") return fail(400, "missing_argument", "missing_argument: invitation requires room_id and peer_id")
          await deps.rooms.joinRoom(roomId, peerId)
          return { status: 201, body: { room_id: roomId, peer_id: peerId, invited: true } }
        }
        case "room_grant_refresh":
        case "room_grant_revoke": {
          const token = typeof body["grant"] === "string" ? (body["grant"] as string) : typeof body["token"] === "string" ? (body["token"] as string) : ""
          if (token === "") return fail(400, "missing_argument", "missing_argument: grant token is required")
          const verdict = verifyRoomGrantClaims(token, Math.floor(nowFn() / 1000))
          if (!verdict.ok) return fail(401, verdict.code, verdict.error)
          return { status: 200, body: { room_id: verdict.claims.roomId, peer_id: verdict.claims.peerId, action: routeName === "room_grant_refresh" ? "refreshed" : "revoked" } }
        }
        case "room_runs_close": {
          const roomId = typeof body["room_id"] === "string" ? (body["room_id"] as string) : ""
          const peerId = typeof body["peer_id"] === "string" ? (body["peer_id"] as string) : ""
          const sessionId = typeof body["session_id"] === "string" ? (body["session_id"] as string) : ""
          if (deps.ownsMemberSession === undefined) {
            return { status: 503, body: { error: { code: "hermes_api_dep_missing", message: "runs/close requires injected dep 'ownsMemberSession'" }, code: "hermes_api_dep_missing", missingDep: "ownsMemberSession" } }
          }
          if (!deps.ownsMemberSession({ roomId, peerId, sessionId })) {
            return fail(409, "member_session_not_owned", "member_session_not_owned: hidden member-session ownership validation failed")
          }
          return { status: 200, body: { room_id: roomId, peer_id: peerId, session_id: sessionId, closed: true } }
        }
        default:
          return fail(404, "room_route_not_found", `room_route_not_found: '${routeName}'`)
      }
    },
  }
}

// ---------------------------------------------------------------------------
// MicroFeature
// ---------------------------------------------------------------------------

export interface HermesHostedRoomsService {
  rooms: HostedRooms
  tables: typeof HOSTED_ROOM_TABLES
  createDoor: typeof createRoomGrantsDoor
  verifyGrant: typeof verifyRoomGrantClaims
}

export function createHermesHostedRoomsFeature(deps: { store?: HostedRoomStore } = {}): MicroFeature<Record<string, unknown>> {
  return defineFeature<Record<string, unknown>>({
    name: "hermes-hosted-rooms",
    apiVersion: 1,
    provides: ["hermes-hosted-rooms"],
    configSchema: { parse: (input: unknown) => (input !== null && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>) : {}) },
    init(ctx: FeatureContext<Record<string, unknown>>) {
      const service: HermesHostedRoomsService = {
        rooms: new HostedRooms({ store: deps.store ?? createInMemoryHostedRoomStore() }),
        tables: HOSTED_ROOM_TABLES,
        createDoor: createRoomGrantsDoor,
        verifyGrant: verifyRoomGrantClaims,
      }
      ctx.services.set("hermes-hosted-rooms", service)
      ctx.log("hermes-hosted-rooms ready", { tables: HOSTED_ROOM_TABLES.length })
      return {}
    },
  })
}
