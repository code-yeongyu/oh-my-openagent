// The person's answer to an older journal no record of the service can place (#14491 follow-up). While the engine
// cannot tell which account a device's memory belongs to, it writes a notice naming the signed-in account and how
// many memory files a "use" would upload; the person answers outside the engine, through the omo SDK's sync.ownership
// call (which the omo sync ownership verbs and the desktop render), with a decision for that same account, and the
// engine applies it at its next cycle. "use" uploads memory across an account boundary, so it carries the file count
// the person was shown and is applied only while that count still holds; "set_aside" moves nothing off the device. A
// decision naming another account is never applied. This module is only the notice and decision files, which that
// call reads and writes; applying a decision lives in ownership-apply.ts.

import { join } from "node:path"

import { readdir } from "../../fs/resilient"
import { AGENTS_DIRNAME, buildIdentityPaths } from "../../identity/layout"
import { type ConfirmPlace, MovedDuringUse, readJson, writeJson } from "./atomic"

export const UNDECIDED_FILE = "omo-sync-undecided.json"
export const DECISION_FILE = "omo-sync-ownership.json"

export interface UndecidedNotice {
  readonly account: string
  readonly files: number
  readonly at: number
}

export type OwnershipChoice = "use" | "set_aside"

export interface OwnershipDecision {
  readonly account: string
  readonly decision: OwnershipChoice
  readonly files: number
}

export type DecideResult =
  | { readonly kind: "recorded" }
  | { readonly kind: "not_undecided" }
  | { readonly kind: "other_account"; readonly account: string }
  | { readonly kind: "changed"; readonly files: number }

/** `confirm`, when given, re-checks the repository's place at the point of use (atomic.ts `ConfirmPlace`). */
export function readUndecided(gitDir: string, confirm?: ConfirmPlace): Promise<UndecidedNotice | null> {
  return readJson<UndecidedNotice | null>(join(gitDir, UNDECIDED_FILE), null, confirm)
}

/** A scanned repository as the caller resolved it, with the check its notice read re-runs at the point of use. */
export interface PlacedRepo {
  readonly repo: string
  readonly confirm?: ConfirmPlace
}

export interface Undecided {
  /** The memory repository whose engine waits for the choice. */
  readonly repo: string
  readonly notice: UndecidedNotice
}

/**
 * Every memory repository under `memoryRoot` whose engine waits for a choice for `account`, in name order. `place`, when
 * given, resolves each scanned repository (null skips it) and supplies the check its notice read re-runs; an entry that
 * moved during that read is skipped.
 */
export async function listUndecided(
  memoryRoot: string,
  account: string,
  place: (repo: string) => Promise<PlacedRepo | null> = async (repo) => ({ repo }),
): Promise<Undecided[]> {
  const names = await readdir(join(memoryRoot, AGENTS_DIRNAME)).catch(() => [] as string[])
  const waiting: Undecided[] = []
  for (const name of names.toSorted()) {
    const placed = await place(buildIdentityPaths(memoryRoot, name).repo)
    if (placed === null) continue
    const notice = await readUndecided(join(placed.repo, ".git"), placed.confirm).catch((error: unknown) => {
      if (error instanceof MovedDuringUse) return null
      throw error
    })
    if (notice?.account === account) waiting.push({ repo: placed.repo, notice })
  }
  return waiting
}

/**
 * Records the person's decision for the repository whose engine is waiting on one. Refuses unless that engine's notice
 * names the same account and, for "use", the same file count the person confirmed.
 */
export async function decideOwnership(
  gitDir: string,
  account: string,
  decision: OwnershipChoice,
  confirmedFiles: number,
  confirm?: ConfirmPlace,
): Promise<DecideResult> {
  const notice = await readUndecided(gitDir, confirm)
  if (notice === null) return { kind: "not_undecided" }
  if (notice.account !== account) return { kind: "other_account", account: notice.account }
  if (decision === "use" && notice.files !== confirmedFiles) return { kind: "changed", files: notice.files }
  const record: OwnershipDecision = { account, decision, files: confirmedFiles }
  await writeJson(join(gitDir, DECISION_FILE), record, confirm)
  return { kind: "recorded" }
}
