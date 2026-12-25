import type { HostClient } from "./host-types.ts"
import type { PromptGatePort } from "./micro-feature.ts"

export interface PromptGateResult {
  status: "dispatched" | "skipped-active" | "skipped-duplicate" | "failed"
  restored?: boolean
  error?: string
}

// Single sanctioned injection route (ARCH §8.1 / PLAN D6). Raw session.prompt*
// calls anywhere else fail the AST audit test. Semantics: reserve per session
// before dispatch, skip when a turn is active, dedupe by marker, restore
// optimistic caller state on skip/failure (caller-observable via `restored`).
export class PromptGate implements PromptGatePort {
  private readonly reserved = new Set<string>()
  private readonly seenMarkers = new Set<string>()
  private readonly active = new Set<string>()
  private holdUntil = new Map<string, number>()

  constructor(
    private readonly client: HostClient,
    private readonly opts: { postDispatchHoldMs?: number; now?: () => number } = {},
  ) {}

  setActive(sessionID: string, active: boolean): void {
    if (active) this.active.add(sessionID)
    else this.active.delete(sessionID)
  }

  async isActive(sessionID: string): Promise<boolean> {
    if (this.active.has(sessionID)) return true
    const hold = this.opts.postDispatchHoldMs ?? 1500
    const until = this.holdUntil.get(sessionID) ?? 0
    const now = (this.opts.now ?? Date.now)()
    return until > now && hold > 0
  }

  async inject(input: {
    sessionID: string
    role?: "system" | "user"
    text: string
    marker?: string
    source: string
  }): Promise<PromptGateResult> {
    const markerKey = input.marker ? `${input.sessionID}:${input.marker}` : undefined
    if (markerKey && this.seenMarkers.has(markerKey)) {
      return { status: "skipped-duplicate", restored: true }
    }
    if (this.reserved.has(input.sessionID)) {
      return { status: "skipped-duplicate", restored: true }
    }
    this.reserved.add(input.sessionID)
    try {
      if (await this.isActive(input.sessionID)) {
        return { status: "skipped-active", restored: true }
      }
      if (markerKey) this.seenMarkers.add(markerKey)
      if (process.env.OMO_PORT_DEBUG === "1") process.stderr.write(`[omo-gate] dispatch session=${input.sessionID} marker=${input.marker ?? "-"} len=${input.text.length}\n`)
      await this.client.session.promptAsync({
        path: { id: input.sessionID },
        body: {
          noReply: true,
          parts: [{ type: "text", text: input.text }],
          ...(input.role === "system" ? { system: input.text } : {}),
        },
      })
      const hold = this.opts.postDispatchHoldMs ?? 1500
      this.holdUntil.set(input.sessionID, (this.opts.now ?? Date.now)() + hold)
      return { status: "dispatched" }
    } catch (err) {
      if (markerKey) this.seenMarkers.delete(markerKey)
      return {
        status: "failed",
        restored: true,
        error: err instanceof Error ? err.message : String(err),
      }
    } finally {
      this.reserved.delete(input.sessionID)
    }
  }
}
