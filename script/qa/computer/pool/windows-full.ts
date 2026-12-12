#!/usr/bin/env bun
// The Windows live tier (computer-live-windows-full.yml): turns the hosted probe's facts into the ledger
// crates/omo-computer-backend-win32/probes/hosted-windows-live.tsv and plans which tier would carry each leg.
//   --ledger <facts.jsonl>... --out <tsv> --host <label> [--measured-at <iso>]
//   --validate <tsv>
//   --plan <tsv> --guest on|off [--out <plan.json>]
//   --compare <committed.tsv> <fresh.tsv>   (exit 1 naming each leg whose verdict moved)
// The lease ledger (crates/omo-computer-backend-win32/probes/hosted-windows-lease.tsv, one row per leg and runner):
//   --lease-ledger <facts.jsonl>... --out <tsv> [--measured-at <iso>]
//   --lease-validate <tsv>
//   --lease-compare <committed.tsv> <fresh.tsv>
import { existsSync, readFileSync, writeFileSync } from "node:fs"

import {
  compareLedgers,
  decideTier,
  LEGS,
  ledgerRows,
  ledgerTsv,
  ledgerVerdicts,
  parseFacts,
  planLegs,
  planLine,
  validateLedger,
} from "./windows-full-ledger.ts"
import { compareLeaseLedgers, leaseLedgerRows, leaseLedgerTsv, validateLeaseLedger } from "./windows-lease-ledger.ts"

function flag(args: readonly string[], name: string): string | null {
  const i = args.indexOf(name)
  const v = i >= 0 ? args[i + 1] : undefined
  return v !== undefined && !v.startsWith("--") ? v : null
}

function required(args: readonly string[], name: string): string {
  const v = flag(args, name)
  if (v === null) throw new Error(`${name} <value> is required`)
  return v
}

function positional(args: readonly string[], after: string): readonly string[] {
  const out: string[] = []
  for (const a of args.slice(args.indexOf(after) + 1)) {
    if (a.startsWith("--")) break
    out.push(a)
  }
  return out
}

function ledger(args: readonly string[]): number {
  const files = positional(args, "--ledger")
  if (files.length === 0) throw new Error("--ledger needs at least one facts file")
  const rows = ledgerRows(readFactsFiles(files), {
    host: required(args, "--host"),
    measuredAt: flag(args, "--measured-at") ?? new Date().toISOString(),
  })
  writeFileSync(required(args, "--out"), ledgerTsv(rows))
  for (const r of rows) console.log(`LEDGER leg=${r.leg} verdict=${r.verdict} evidence=${r.evidence}`)
  return 0
}

function validate(args: readonly string[]): number {
  const path = required(args, "--validate")
  const errors = validateLedger(readFileSync(path, "utf8"))
  for (const e of errors) console.log(`LEDGER invalid: ${e}`)
  if (errors.length === 0) console.log(`LEDGER valid rows=${LEGS.length} file=${path}`)
  return errors.length === 0 ? 0 : 1
}

function plan(args: readonly string[]): number {
  const guest = required(args, "--guest")
  if (guest !== "on" && guest !== "off") throw new Error("--guest takes on or off")
  const legs = planLegs(ledgerVerdicts(readFileSync(required(args, "--plan"), "utf8")), guest === "on")
  for (const p of legs) console.log(planLine(p))
  console.log(`WINDOWS_FULL_TIER=${decideTier(legs)}`)
  const out = flag(args, "--out")
  if (out !== null) writeFileSync(out, `${JSON.stringify(legs)}\n`)
  return 0
}

function compare(args: readonly string[]): number {
  const [committed, fresh] = positional(args, "--compare")
  if (committed === undefined || fresh === undefined) throw new Error("--compare needs <committed.tsv> <fresh.tsv>")
  const drift = compareLedgers(readFileSync(committed, "utf8"), readFileSync(fresh, "utf8"))
  for (const d of drift) console.log(`LEDGER drift: ${d}`)
  if (drift.length === 0) console.log(`LEDGER matches ${committed}: every verdict re-measured`)
  else
    console.log(
      `LEDGER drift in ${drift.length} leg(s): re-measure on purpose and commit the new ledger with its reason`,
    )
  return drift.length === 0 ? 0 : 1
}

function readFactsFiles(files: readonly string[]) {
  const missing = files.filter((f) => !existsSync(f))
  for (const f of missing) console.log(`facts file absent: ${f} (its legs read UNMEASURED)`)
  const parsed = files.map((f) => parseFacts(existsSync(f) ? readFileSync(f, "utf8") : ""))
  const rejected = parsed.reduce((n, p) => n + p.rejected, 0)
  if (rejected > 0) console.log(`facts lines rejected: ${rejected}`)
  return parsed.flatMap((p) => p.facts)
}

function leaseLedger(args: readonly string[]): number {
  const files = positional(args, "--lease-ledger")
  if (files.length === 0) throw new Error("--lease-ledger needs at least one facts file")
  const rows = leaseLedgerRows(readFactsFiles(files), flag(args, "--measured-at") ?? new Date().toISOString())
  writeFileSync(required(args, "--out"), leaseLedgerTsv(rows))
  for (const r of rows) console.log(`LEASE leg=${r.leg} runner=${r.runner} verdict=${r.verdict} evidence=${r.evidence}`)
  return 0
}

function leaseValidate(args: readonly string[]): number {
  const path = required(args, "--lease-validate")
  const errors = validateLeaseLedger(readFileSync(path, "utf8"))
  for (const e of errors) console.log(`LEASE invalid: ${e}`)
  if (errors.length === 0) console.log(`LEASE valid file=${path}`)
  return errors.length === 0 ? 0 : 1
}

function leaseCompare(args: readonly string[]): number {
  const [committed, fresh] = positional(args, "--lease-compare")
  if (committed === undefined || fresh === undefined)
    throw new Error("--lease-compare needs <committed.tsv> <fresh.tsv>")
  const drift = compareLeaseLedgers(readFileSync(committed, "utf8"), readFileSync(fresh, "utf8"))
  for (const d of drift) console.log(`LEASE drift: ${d}`)
  if (drift.length === 0) console.log(`LEASE matches ${committed}: every verdict re-measured`)
  return drift.length === 0 ? 0 : 1
}

function main(args: readonly string[]): number {
  if (args.includes("--lease-ledger")) return leaseLedger(args)
  if (args.includes("--lease-validate")) return leaseValidate(args)
  if (args.includes("--lease-compare")) return leaseCompare(args)
  if (args.includes("--ledger")) return ledger(args)
  if (args.includes("--validate")) return validate(args)
  if (args.includes("--compare")) return compare(args)
  if (args.includes("--plan")) return plan(args)
  console.error("usage: windows-full.ts --ledger|--validate|--compare|--plan (see the header)")
  return 2
}

if (import.meta.main) process.exit(main(process.argv.slice(2)))
