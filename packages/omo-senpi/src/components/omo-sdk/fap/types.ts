import type { OmoFailure } from "../contract/failure"

export type ForeignAddress = `fap:v1:${string}`
export type FinalStatus = "success" | "error" | "interrupted" | "canceled" | "lost"
type Answer<T> = Promise<({ kind: "ok"; thread: ForeignAddress } & T) | OmoFailure>
export type ForeignPreset = "full-access" | "accept-edits" | "auto" | "read-only"
type Create = ({ harness: string } | { writes: readonly string[] } | { json_schema: Record<string, unknown> }) & {
  harness?: string
  permission_preset: ForeignPreset
  writes?: readonly string[]
  json_schema?: Record<string, unknown>
  prompt?: string
  model?: string
  idempotency_key?: string
}

export type ForeignMembers = {
  "threads.create": (input: Create) => Answer<{ turn_id?: string; delivery_id?: string }>
  "threads.send": (input: {
    thread: ForeignAddress
    message: string
    delivery: "follow_up"
    idempotency_key?: string
  }) => Answer<{ turn_id: string; delivery_id: string }>
  "threads.read": (input: { thread: ForeignAddress; delivery_id: string }) => Answer<{
    turn_id: string
    status: FinalStatus | "pending"
    reason?: "structured_output_invalid"
  }>
  "threads.close": (input: {
    thread: ForeignAddress
  }) => Answer<{ closed: boolean; reason: "closed" | "already_closed" | "turn_running" }>
}

export type ForeignCall = (key: string, input: Record<string, unknown>, extra: readonly unknown[]) => Promise<unknown>
