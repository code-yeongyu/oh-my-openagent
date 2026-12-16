import { createHash, randomBytes } from "node:crypto"
import { z } from "zod"
import type { RecoveryClockReading } from "./recovery-clock"
import { credentialOwnerSchema as ownerSchema, sameStableOwner, type CredentialOwner } from "./credential-owner"
export type { CredentialOwner } from "./credential-owner"

// requestApi allows 30 seconds for transport; reserve another 5 seconds for arrival/clock error.
export const REFRESH_SEND_BUDGET_MS = 60_000 - 30_000 - 5_000
// A lookup never rotates. Its shorter transport bound leaves time after a full rotation timeout.
export const LOOKUP_TIMEOUT_MS = 10_000
export const LOOKUP_BUDGET_MS = 60_000 - LOOKUP_TIMEOUT_MS - 5_000
const clockSchema = z.object({
  wallTimeMs: z.number().int().nonnegative().safe(),
  continuousTimeMs: z.number().finite().nonnegative(),
  bootId: z.string().min(1),
})
const proofSchema = z.object({
  origin: z.string().url(),
  refreshTokenHash: z.string().regex(/^[a-f0-9]{64}$/),
  idempotencyKey: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  firstSend: clockSchema,
  deadline: z.number().int().nonnegative().safe(),
})
const legacySchema = proofSchema.extend({
  writerProtocol: z.literal(1),
  state: z.literal("sent_unknown"),
  deviceId: z.string().min(1),
})
const refreshAttemptSchema = proofSchema.extend({
  writerProtocol: z.literal(2),
  owner: ownerSchema,
  state: z.enum(["ready", "sent_unknown", "successor_received_uncommitted", "exhausted"]),
})
export type RefreshAttempt = z.infer<typeof refreshAttemptSchema>

const refreshTokenHash = (token: string): string => createHash("sha256").update(token).digest("hex")
export const sameOwner = sameStableOwner

function proof(
  origin: string,
  token: string,
  reading: RecoveryClockReading,
  key = randomBytes(32).toString("base64url"),
) {
  return {
    origin,
    refreshTokenHash: refreshTokenHash(token),
    idempotencyKey: key,
    firstSend: { ...reading },
    deadline: reading.wallTimeMs + REFRESH_SEND_BUDGET_MS,
  }
}

type LegacyIdentity = { readonly device: { readonly id: string }; readonly refreshToken: string }

export function newLegacyAttempt(origin: string, current: LegacyIdentity, reading: RecoveryClockReading) {
  return {
    ...proof(origin, current.refreshToken, reading),
    deadline: reading.wallTimeMs + LOOKUP_BUDGET_MS,
    writerProtocol: 1 as const,
    state: "sent_unknown" as const,
    deviceId: current.device.id,
  }
}

export function eligibleLegacyAttempt(
  raw: unknown,
  origin: string,
  current: LegacyIdentity,
  reading: RecoveryClockReading | null,
  operation: "rotate" | "lookup" = "lookup",
) {
  const parsed = legacySchema.safeParse(raw)
  if (!parsed.success || parsed.data.deviceId !== current.device.id) return null
  return eligibleProof(
    parsed.data,
    origin,
    current.refreshToken,
    reading,
    LOOKUP_BUDGET_MS,
    operation === "rotate" ? REFRESH_SEND_BUDGET_MS : LOOKUP_BUDGET_MS,
  )
}

export function newRefreshAttempt(
  origin: string,
  owner: CredentialOwner,
  token: string,
  reading: RecoveryClockReading,
  idempotencyKey?: string,
): RefreshAttempt {
  return {
    writerProtocol: 2,
    ...proof(origin, token, reading, idempotencyKey),
    owner: { ...owner },
    state: "ready",
  }
}

export function eligibleAttempt(
  raw: unknown,
  origin: string,
  owner: CredentialOwner,
  token: string,
  reading: RecoveryClockReading | null,
): RefreshAttempt | null {
  const parsed = refreshAttemptSchema.safeParse(raw)
  if (!parsed.success) return null
  const attempt = parsed.data
  if (attempt.state === "exhausted") return null
  if (!sameOwner(attempt.owner, owner) || attempt.owner.generation !== owner.generation) return null
  return eligibleProof(attempt, origin, token, reading)
}

function eligibleProof<T extends z.infer<typeof proofSchema>>(
  attempt: T,
  origin: string,
  token: string,
  reading: RecoveryClockReading | null,
  budget = REFRESH_SEND_BUDGET_MS,
  sendBudget = budget,
): T | null {
  const clock = clockSchema.safeParse(reading)
  if (!clock.success) return null
  const current = clock.data
  if (
    attempt.origin !== origin ||
    attempt.refreshTokenHash !== refreshTokenHash(token) ||
    attempt.firstSend.bootId !== current.bootId ||
    attempt.deadline !== attempt.firstSend.wallTimeMs + budget
  )
    return null
  const wallElapsed = current.wallTimeMs - attempt.firstSend.wallTimeMs
  const continuousElapsed = current.continuousTimeMs - attempt.firstSend.continuousTimeMs
  // The boot's continuous clock counts suspend and is the authority within one boot. A wall step after wake (NTP, either
  // way) moves only the wall clock, so it never ends recovery by itself (desktop#8613); the larger elapsed time is judged,
  // so neither clock running behind can hide a sleep past the budget.
  if (continuousElapsed < 0) return null
  if (Math.max(wallElapsed, continuousElapsed) >= sendBudget) return null
  return attempt
}
