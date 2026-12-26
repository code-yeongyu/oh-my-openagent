import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { SwarmDrive } from "./drive"
import { IssueBoard } from "./issue-board"
import { swarmRootDir } from "./paths"
import type { AskKind, SwarmAsk, SwarmLimits, SwarmState } from "./types"

/**
 * The only persistence layer for a swarm. State lives in durable
 * rows under the swarm root; every mutation atomically rewrites
 * state.json (tmp + rename). A fresh store over the same directory
 * (restarted pod) sees identical state, so the Captain can re-plan
 * deterministically from committed rows alone.
 */
export class SwarmStore {
  readonly projectRoot: string
  readonly id: string
  readonly root: string
  readonly drive: SwarmDrive
  readonly issues: IssueBoard

  constructor(args: { readonly projectRoot: string; readonly id: string; readonly baseDir?: string | null }) {
    this.projectRoot = args.projectRoot
    this.id = args.id
    this.root = swarmRootDir({ projectRoot: args.projectRoot, swarmId: args.id, baseDir: args.baseDir })
    mkdirSync(this.root, { recursive: true })
    this.drive = new SwarmDrive(join(this.root, "drive"))
    this.issues = new IssueBoard(join(this.root, "issues-board"))
  }

  private statePath(): string {
    return join(this.root, "state.json")
  }

  load(): SwarmState | null {
    const file = this.statePath()
    if (!existsSync(file)) return null
    return JSON.parse(readFileSync(file, "utf8")) as SwarmState
  }

  save(state: SwarmState): SwarmState {
    const file = this.statePath()
    const tmp = `${file}.tmp-${process.pid}`
    writeFileSync(tmp, JSON.stringify(state, null, 2), "utf8")
    renameSync(tmp, file)
    return state
  }

  create(args: {
    readonly goal: string
    readonly verificationBar: string | null
    readonly limits: SwarmLimits
    readonly status: SwarmState["status"]
  }): SwarmState {
    const now = new Date().toISOString()
    return this.save({
      id: this.id,
      goal: args.goal,
      verificationBar: args.verificationBar,
      status: args.status,
      limits: args.limits,
      spentUsd: 0,
      runningMemoryGb: 0,
      crew: [],
      asks: [],
      createdAt: now,
      updatedAt: now,
    })
  }

  mutate(fn: (state: SwarmState) => SwarmState): SwarmState {
    const current = this.load()
    if (!current) throw new Error(`swarm not found: ${this.id}`)
    return this.save({ ...fn(current), updatedAt: new Date().toISOString() })
  }

  /** At most one open Ask per (kind, title): re-opening returns the existing Ask. */
  addAsk(args: {
    readonly kind: AskKind
    readonly title: string
    readonly body: string | null
    readonly proposedLimits: SwarmLimits | null
  }): SwarmAsk {
    const state = this.load()
    if (!state) throw new Error(`swarm not found: ${this.id}`)
    const existing = state.asks.find((a) => a.status === "open" && a.kind === args.kind && a.title === args.title)
    if (existing) return existing
    const ask: SwarmAsk = {
      id: `ask-${this.id}-${state.asks.length + 1}-${Date.now().toString(36)}`,
      kind: args.kind,
      title: args.title,
      body: args.body,
      proposedLimits: args.proposedLimits,
      status: "open",
      answer: null,
      createdAt: new Date().toISOString(),
      answeredAt: null,
    }
    this.save({ ...state, asks: [...state.asks, ask] })
    return ask
  }

  answerAsk(askId: string, status: "approved" | "rejected" | "answered", answer: string | null): SwarmAsk {
    const state = this.load()
    if (!state) throw new Error(`swarm not found: ${this.id}`)
    const ask = state.asks.find((a) => a.id === askId)
    if (!ask) throw new Error(`ask not found: ${askId}`)
    const updated: SwarmAsk = { ...ask, status, answer, answeredAt: new Date().toISOString() }
    const asks = state.asks.map((a) => (a.id === askId ? updated : a))
    let next: SwarmState = { ...state, asks }
    if (status === "approved" && ask.proposedLimits) {
      next = {
        ...next,
        limits: ask.proposedLimits,
        status: next.status === "awaiting_approval" || next.status === "parked" ? "active" : next.status,
      }
    }
    this.save(next)
    return updated
  }
}
