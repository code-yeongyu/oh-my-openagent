import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { z } from "zod"
import type { OpenLanding, Plan } from "./release-state-plan.ts"

const MAX_SAME_LEASE_NON_CONVERGING_RUNS = 2
export const LEASE_STATE_FILENAME = "lease-state.json"

const OpenLandingSchema = z.object({
  number: z.number().int().positive(),
  state: z.enum(["OPEN", "CLOSED", "MERGED"]).optional(),
  branch: z.string().min(1),
  head: z.string(),
  title: z.string(),
  body: z.string(),
  armed: z.boolean(),
  mergeable: z.enum(["MERGEABLE", "CONFLICTING", "UNKNOWN"]).optional(),
  mergeStateStatus: z.string().optional(),
})

const SnapshotSchema = z.object({
  devOid: z.string().optional(),
  masterOid: z.string().optional(),
  refs: z.record(z.string(), z.string()).optional(),
  published: z.array(z.string()),
  open: z.array(OpenLandingSchema),
})

const LeaseStateSchema = z.object({
  leaseKey: z.string(),
  consecutiveNonConverging: z.number().int().nonnegative(),
  lastReason: z.string(),
  updatedAt: z.string(),
})

export type LeaseState = z.infer<typeof LeaseStateSchema>

export type InventorySnapshot = {
  readonly devOid?: string
  readonly masterOid?: string
  readonly refs: ReadonlyMap<string, string>
  readonly published: ReadonlySet<string>
  readonly open: readonly OpenLanding[]
}

export class ReconcileWedgeError extends Error {
  readonly leaseKey: string
  readonly consecutiveRuns: number
  readonly reason: string

  constructor(params: { readonly leaseKey: string; readonly consecutiveRuns: number; readonly reason: string }) {
    super(
      `Release-state reconciler wedged: ${params.consecutiveRuns} consecutive non-converging runs on unchanged lease ${params.leaseKey} (${params.reason})`,
    )
    this.name = "ReconcileWedgeError"
    this.leaseKey = params.leaseKey
    this.consecutiveRuns = params.consecutiveRuns
    this.reason = params.reason
  }
}

export function readInventory(dir: string): InventorySnapshot {
  const snapshotPath = join(dir, "snapshot.json")
  if (existsSync(snapshotPath)) {
    const parsed = SnapshotSchema.parse(JSON.parse(readFileSync(snapshotPath, "utf8")))
    const devOid = parsed.devOid && parsed.devOid.length > 0 ? parsed.devOid : undefined
    const masterOid = parsed.masterOid && parsed.masterOid.length > 0 ? parsed.masterOid : undefined
    return {
      devOid,
      masterOid,
      refs: new Map(Object.entries(parsed.refs ?? {})),
      published: new Set(parsed.published),
      open: parsed.open,
    }
  }
  const lines = (file: string) => readFileSync(join(dir, file), "utf8").trim().split("\n").filter(Boolean)
  const open = lines("open").map((line) => OpenLandingSchema.parse(JSON.parse(line)))
  return {
    refs: new Map(),
    published: new Set(lines("published")),
    open,
  }
}

export function buildPlanLeaseKey(plan: Plan, targetLanding?: string): string {
  const selected = plan.selected
  if (!selected) return `${plan.base}:${plan.mirror}:none`
  return `${plan.base}:${plan.mirror}:${selected.tag}:${selected.stamp}:${targetLanding ?? selected.head}`
}

function isNotFoundError(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT"
}

function readLeaseState(statePath: string): LeaseState | null {
  let raw: string
  try {
    raw = readFileSync(statePath, "utf8")
  } catch (error) {
    if (isNotFoundError(error)) return null
    throw error
  }
  return LeaseStateSchema.parse(JSON.parse(raw))
}

function writeLeaseState(statePath: string, state: LeaseState): void {
  mkdirSync(dirname(statePath), { recursive: true })
  writeFileSync(statePath, `${JSON.stringify(state)}\n`)
}

export function clearLeaseState(statePath: string, leaseKey: string): void {
  writeLeaseState(statePath, {
    leaseKey,
    consecutiveNonConverging: 0,
    lastReason: "converged",
    updatedAt: new Date().toISOString(),
  })
}

export type NonConvergenceDecision =
  | { readonly kind: "requeue"; readonly state: LeaseState }
  | { readonly kind: "wedge"; readonly state: LeaseState; readonly error: ReconcileWedgeError }

export function recordSameLeaseNonConvergence(params: {
  readonly statePath: string
  readonly leaseKey: string
  readonly reason: string
  readonly maxRuns?: number
}): NonConvergenceDecision {
  const maxRuns = params.maxRuns ?? MAX_SAME_LEASE_NON_CONVERGING_RUNS
  const previous = readLeaseState(params.statePath)
  const consecutiveNonConverging =
    previous !== null && previous.leaseKey === params.leaseKey ? previous.consecutiveNonConverging + 1 : 1
  const next: LeaseState = {
    leaseKey: params.leaseKey,
    consecutiveNonConverging,
    lastReason: params.reason,
    updatedAt: new Date().toISOString(),
  }
  writeLeaseState(params.statePath, next)
  if (consecutiveNonConverging >= maxRuns) {
    return {
      kind: "wedge",
      state: next,
      error: new ReconcileWedgeError({
        leaseKey: params.leaseKey,
        consecutiveRuns: consecutiveNonConverging,
        reason: params.reason,
      }),
    }
  }
  return { kind: "requeue", state: next }
}

if (import.meta.main) {
  const [command, statePath] = process.argv.slice(2)
  if (command !== "validate-lease" || !statePath) {
    throw new Error("usage: release-state-inventory.ts validate-lease <lease-state.json>")
  }
  const state = readLeaseState(statePath)
  if (state === null) throw new Error(`missing lease state file: ${statePath}`)
}
