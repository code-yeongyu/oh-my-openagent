import { withLedgerLock } from "../agreements/ledger"
import { writeAgreements } from "./agreement-recovery"
import { isUnappliedStaleFactsRecovery } from "./recovery-ownership"
import { ledgerPaths, type AgreementEvent } from "../agreements/types"
import type { AgreementExtractionRecord, AgreementsPolicy, FactsKnownAgreement } from "../agreements/types"
import type { GitCommitAuthor, GitMemoryRepo } from "../git"
import { parseClaimReceipt, type ClaimReceipt } from "../provenance"
import { applyFactsRecovery, findFactsBatchReceipt } from "./recovery"
import { factsRecordsHash, planFactsMutation, type FactsApplyRecovery } from "./mutation-plan"
import type { FactsAliasTie, FactsPeopleRouting } from "./person-routing"
import type { FactsQueueEntry } from "./schema"

export interface FactsPersonReference {
  readonly name: string
  readonly aliases: readonly string[]
}

// `receipt` is optional only for records written before #10488; the record tool always attaches one.
export type FactsExtractionRecord =
  | {
      readonly scope: "person"
      readonly person: FactsPersonReference
      readonly text: string
      readonly date: string
      readonly receipt?: ClaimReceipt
    }
  | { readonly scope: "project"; readonly text: string; readonly date: string; readonly receipt?: ClaimReceipt }

export interface FactsBatch {
  readonly batchId: string
  readonly records: readonly FactsExtractionRecord[]
  readonly agreements?: readonly AgreementExtractionRecord[]
}

export interface FactsKnownPerson {
  readonly slug: string
  readonly displayName: string
  readonly aliases: readonly string[]
}

export interface FactsPayload {
  readonly version: 1
  readonly agreementEventVersion?: 1
  readonly identity: string
  readonly today: string
  readonly entries: readonly FactsQueueEntry[]
  readonly knownPeople: readonly FactsKnownPerson[]
  readonly primaryHuman: { readonly slug: "human"; readonly aliases: readonly string[] }
  readonly agreements?: readonly FactsKnownAgreement[]
  readonly agreements_omitted?: number
}

export type ApplyFactsBatchResult =
  | { readonly outcome: "committed"; readonly sha: string; readonly affectedPaths: readonly string[] }
  | { readonly outcome: "no_facts"; readonly affectedPaths: readonly [] }
  | { readonly outcome: "parent_dirty"; readonly detail?: string }

export interface ApplyFactsBatchOptions {
  readonly recovery?: FactsApplyRecovery
  readonly onAgreementEvent?: (event: AgreementEvent) => void
  readonly people?: FactsPeopleRouting
  readonly agreements?: AgreementsPolicy
  readonly onAliasTie?: (tie: FactsAliasTie) => void
  readonly publishRecovery?: (recovery: FactsApplyRecovery) => Promise<void>
  /** For a batch nobody will queue again: plan it anew when other commits changed its files in between. */
  readonly replanAfterOtherCommits?: boolean
}

export class FactsExtractionValidationError extends Error {
  override readonly name = "FactsExtractionValidationError"
}

export function parseFactsExtractionJsonl(raw: string): FactsExtractionRecord[] {
  const records: FactsExtractionRecord[] = []
  for (const [index, line] of raw.split(/\r?\n/).entries()) {
    if (line.trim().length === 0) continue
    let value: unknown
    try {
      value = JSON.parse(line)
    } catch {
      throw invalid(index, "line is not valid JSON")
    }
    records.push(parseFactsExtractionRecord(value, index))
  }
  return records
}

export async function applyFactsBatch(
  repo: GitMemoryRepo,
  batch: FactsBatch,
  author: GitCommitAuthor,
  options: ApplyFactsBatchOptions = {},
): Promise<ApplyFactsBatchResult> {
  return withLedgerLock(repo, undefined, () => applyFactsUnderLock(repo, batch, author, options))
}

export async function applyFactsUnderLock(
  repo: GitMemoryRepo,
  batch: FactsBatch,
  author: GitCommitAuthor,
  options: ApplyFactsBatchOptions,
): Promise<ApplyFactsBatchResult> {
  validateFactsBatchId(batch.batchId)
  const count = factsBatchSize(batch)
  let recovery = options.recovery
  if (recovery) validateFactsRecovery(recovery, batch)
  if (count === 0) return { outcome: "no_facts", affectedPaths: [] }
  const prior = await findFactsBatchReceipt(repo, batch.batchId)
  if (prior) {
    const commits = await repo.log({ includePaths: true, grep: [batch.batchId] })
    return {
      outcome: "committed",
      sha: prior.sha,
      affectedPaths: commits.find((c) => c.sha === prior.sha)?.paths ?? [],
    }
  }
  try {
    const sha = !recovery ? await writeAgreements(repo, batch, author, options) : undefined
    if (!recovery && !batch.records.length)
      return sha
        ? { outcome: "committed", sha, affectedPaths: ledgerPaths }
        : { outcome: "no_facts", affectedPaths: [] }
    if (!recovery || (await isUnappliedStaleFactsRecovery(repo, recovery, options.replanAfterOtherCommits))) {
      recovery = await planFactsMutation(repo, batch, options.people, options.onAliasTie)
      if (!recovery.paths.length) return { outcome: "no_facts", affectedPaths: [] }
      await options.publishRecovery?.(recovery)
    }
    const result = await applyFactsRecovery(repo, recovery, count, author)
    return sha && result.outcome === "committed"
      ? { ...result, affectedPaths: [...ledgerPaths, ...result.affectedPaths] }
      : result
  } catch (error) {
    if (error instanceof Error && error.name === "FactsPlanParentDirtyError")
      return { outcome: "parent_dirty", detail: error.message }
    throw error
  }
}

function validateFactsRecovery(recovery: FactsApplyRecovery, batch: FactsBatch): void {
  validateFactsBatchId(batch.batchId)
  if (
    recovery.version !== 1 ||
    (recovery.agreementEventVersion !== undefined && recovery.agreementEventVersion !== 1) ||
    recovery.batchId !== batch.batchId ||
    recovery.recordsHash !== factsRecordsHash(batch.records, batch.agreements) ||
    !Array.isArray(recovery.paths) ||
    recovery.paths.some((entry, index) => index > 0 && (recovery.paths[index - 1]?.path ?? "") >= entry.path)
  ) {
    // No later pass can apply it. Maintenance removes a plan only on this mark, whichever copy threw it.
    throw Object.assign(new TypeError("Invalid facts applyRecovery envelope"), { damagedPlan: true })
  }
}

export function factsBatchSize(batch: FactsBatch): number {
  return batch.records.length + (batch.agreements?.length ?? 0)
}

export function parseFactsExtractionRecord(value: unknown, index: number): FactsExtractionRecord {
  if (!isRecord(value)) throw invalid(index, "record must be an object")
  const text = nonEmpty(value.text)
  const date = validDate(value.date)
  if (text === undefined) throw invalid(index, "text must be non-empty")
  if (date === undefined) throw invalid(index, "date must be YYYY-MM-DD")
  const receipt = value.receipt === undefined ? undefined : parseClaimReceipt(value.receipt)
  if (value.receipt !== undefined && receipt === undefined) throw invalid(index, "receipt is malformed")
  const withReceipt = receipt === undefined ? {} : { receipt }
  if (value.scope === "project") {
    // Models that fill every optional property (GPT through OpenAI-compatible proxies, #10918)
    // send an empty person on project facts. That carries no person, so it is dropped; a project
    // record naming a real person is still a contradiction and is refused.
    if ("person" in value && !isPlaceholderPerson(value.person))
      throw invalid(index, "project record must not carry person")
    assertKeys(value, ["scope", "person", "text", "date", "receipt"], index)
    return { scope: "project", text, date, ...withReceipt }
  }
  if (value.scope !== "person") throw invalid(index, "scope must be person or project")
  if (!("person" in value)) throw invalid(index, "person record requires person")
  assertKeys(value, ["scope", "person", "text", "date", "receipt"], index)
  if (!isRecord(value.person)) throw invalid(index, "person must be an object")
  assertKeys(value.person, ["name", "aliases"], index)
  const name = nonEmpty(value.person.name)
  if (name === undefined || !Array.isArray(value.person.aliases))
    throw invalid(index, "person requires name and aliases")
  const given: readonly unknown[] = value.person.aliases
  if (!given.every((alias) => typeof alias === "string")) throw invalid(index, "person aliases must be strings")
  // A model without an alias to give may send a blank one.
  const aliases = given.flatMap((alias) => nonEmpty(alias) ?? [])
  return { scope: "person", person: { name, aliases }, text, date, ...withReceipt }
}

// Only null-like tokens that cannot be a name. A short word such as "Na" is a real surname, so a
// project record carrying it is refused as a real person, never dropped as a placeholder.
const PLACEHOLDER_NAMES = new Set(["n/a", "none", "null", "undefined", "unknown", "-"])

function isPlaceholderName(value: unknown): boolean {
  if (value === undefined || value === null) return true
  return typeof value === "string" && (value.trim().length === 0 || PLACEHOLDER_NAMES.has(value.trim().toLowerCase()))
}

function isPlaceholderPerson(value: unknown): boolean {
  if (!isRecord(value)) return isPlaceholderName(value)
  if (Object.keys(value).some((key) => key !== "name" && key !== "aliases")) return false
  const aliases = value.aliases
  const emptyAliases =
    aliases === undefined ||
    aliases === null ||
    (Array.isArray(aliases) && aliases.every((alias) => typeof alias === "string" && alias.trim().length === 0))
  return isPlaceholderName(value.name) && emptyAliases
}

function assertKeys(value: Record<string, unknown>, allowed: readonly string[], index: number): void {
  const extra = Object.keys(value).find((key) => !allowed.includes(key))
  if (extra !== undefined) throw invalid(index, `unexpected field: ${extra}`)
}

function validateFactsBatchId(batchId: string): void {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(batchId)) {
    throw new TypeError("facts batchId must be a UUID v4")
  }
}

function validDate(value: unknown): string | undefined {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return undefined
  return new Date(`${value}T00:00:00.000Z`).toISOString().slice(0, 10) === value ? value : undefined
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function invalid(index: number, message: string): FactsExtractionValidationError {
  return new FactsExtractionValidationError(`facts extraction line ${index + 1}: ${message}`)
}
