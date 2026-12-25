// dori-gate core (DORI-COMPAT-PLAN 2.2 dori-gate row, 2.4 pr-gate row,
// 3.4 W3a, 5 K2, 7 W3a exit): pure logic for the gate feature lane. No
// tools, no microlith, no filesystem or network access. The dori-gate
// feature consumes this module and supplies the live ports.
//
// Return styles (one per function, fixed):
// - scanVerdict returns a discriminated result and never throws on
//   malformed text: { ok: true, verdict, line } or
//   { ok: false, code, error, line? }. Line numbers are 1-based.
// - parseDoneContract returns { signals, problems } and never throws on
//   malformed text.
// - verifyDoneSignals returns { ok, results } and never throws on a port
//   failure; a throw, a missing port, or a malformed port result becomes
//   a per-signal failure with reason "port_unavailable: <message>".
// - makeReceipt and receiptPathFor throw DoriSdkError (kind "usage") on
//   invalid input, following the kernel dialect in dori-helpers.ts.
//
// Verdict grammar (scanVerdict):
// - A valid verdict line is exactly "VERDICT:" at column 0 (no leading
//   whitespace, no list marker), followed by optional spaces or tabs, the
//   value PASS or BLOCKED (case-sensitive uppercase), and optional spaces
//   or tabs, then end of line. Lines split on CRLF, CR, or LF.
// - A column-zero "VERDICT:" line whose whole remainder is not exactly
//   PASS or BLOCKED (empty value, lowercase value, unknown word, or extra
//   tokens after the value) is an unknown verdict value.
// - A verdict-looking line is any line where bulleted or indented text is
//   followed by "VERDICT:" regardless of the value after it. Bulleted
//   means /^\s*(?:[-*+]|\d+[.)])\s+VERDICT:/ (marker, whitespace, then
//   VERDICT:). Indented means /^\s+VERDICT:/ and not bulleted.
//   Verdict-looking lines never count as valid. Any bulleted or indented
//   verdict-looking line anywhere in the text poisons the scan, even when
//   a valid column-zero verdict is also present.
// - Everything else is ignored: lowercase "verdict:", "VERDICT:" appearing
//   mid-sentence, blockquoted verdicts, and lines with text before VERDICT:.
// - Refusal precedence is fixed by category, not by position:
//   bulleted_verdict, then indented_verdict, then unknown_verdict_value,
//   then conflicting_verdicts (multiple valid lines with differing values)
//   or duplicate_verdict (multiple valid lines with the same value; a
//   repeat is a refusal too, for gate discipline), then missing_verdict.
//   For bulleted, indented, and unknown refusals, line is the first line
//   of that category. For conflicting and duplicate refusals, line is the
//   second valid verdict line. Exactly one valid verdict line and no
//   poisoning line yields ok:true.
//
// Done contract grammar (parseDoneContract):
// - A candidate line matches /^\s*Done\s*=\s*(.*)$/ after line splitting:
//   optional leading whitespace, the literal case-sensitive word Done,
//   optional whitespace, "=", optional whitespace, then the rest.
//   Non-candidate lines are ignored, including lowercase "done = ..." and
//   lines where Done = appears mid-sentence.
// - The rest splits at the first ":". The part before it, trimmed, is the
//   kind and must be exactly one of DONE_KINDS (case-sensitive). The part
//   after it, trimmed of leading and trailing whitespace, is the spec;
//   internal whitespace is preserved exactly. Specs may contain colons
//   (URLs, commands). A candidate with no colon, an empty kind, an unknown
//   kind, or an empty spec produces exactly one problem entry, checked in
//   that order, and no signal.
//
// Done signal verification (verifyDoneSignals):
// - Ports are called live, once per signal, in signal order, at
//   verification time. No caching and no deduplication: duplicate signals
//   call the port again. Each port may return its result directly or as a
//   promise. A missing port, a throw, or a malformed result fails only
//   that signal with code "port_unavailable".
// - merged: prState(spec).state === "merged".
// - closed: prState(spec).state is "closed" or "merged" (a merged PR is
//   closed; merged accepts "merged" only and stays strict).
// - published: when spec matches /^https?:\/\//i the urlFetch path decides
//   (ok === true passes); otherwise the prState path decides with the
//   merged rule. Ambiguity is resolved by the spec shape alone.
// - command: spec splits into argv on runs of whitespace (naive split, no
//   shell, no quoting support: quote characters stay inside tokens). An
//   empty argv fails with reason "empty_command: ..." without calling the
//   port. Otherwise commandRun(argv) passes when exitCode === 0.
// - file: fileExists(spec) === true passes.
// - url: urlFetch(spec).ok === true passes.
// - Failure reasons: state mismatches use
//   'state_mismatch: expected <label>, got "<state>"'; url failures use
//   "url_not_ok: status <n>"; command failures use
//   "command_exit_nonzero: exitCode <n>"; file failures use
//   "file_not_found: <spec>"; unknown runtime kinds use
//   "unknown_kind: <kind>"; port failures use "port_unavailable: <msg>"
//   (the outcome_unknown-style per-signal marker; callers map the prefix
//   to the outcome_unknown dialect).
// - An empty signals array verifies vacuously: { ok: true, results: [] }.
//
// Receipts:
// - pr must match /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/ and contain no ".."
//   substring. headSha must match /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/ and
//   contain no ".." substring. headSha is an opaque head identifier here:
//   callers pin it to the exact git head before calling; this module only
//   guarantees a filename-safe charset, not hex shape or length 40.
// - makeReceipt copies checks (name and state trimmed, both non-empty),
//   validates verdict, and normalizes at (epoch ms number, date string,
//   or Date) to an ISO createdAt; omitted at means now.
// - receiptPathFor(dataDir, pr, headSha) returns
//   join(dataDir, "dori", "receipts", "<pr>@<headSha>.json") where dataDir
//   is the kernel dataDir root. Slash, backslash, "@", whitespace, a
//   leading dot or separator, and ".." are refused by the charset above.
// - receiptMatchesHead is exact string equality, no trimming or case
//   folding. Non-object receipts and non-string heads return false.

import { join } from "node:path"
import { DoriSdkError } from "../kernel/dori-helpers.ts"

export const GATE_VERDICTS = ["PASS", "BLOCKED"] as const
export type GateVerdict = (typeof GATE_VERDICTS)[number]

export const SCAN_VERDICT_REFUSAL_CODES = [
  "missing_verdict",
  "indented_verdict",
  "bulleted_verdict",
  "conflicting_verdicts",
  "duplicate_verdict",
  "unknown_verdict_value",
] as const
export type ScanVerdictRefusalCode = (typeof SCAN_VERDICT_REFUSAL_CODES)[number]

export type ScanVerdictResult =
  | { ok: true; verdict: GateVerdict; line: number }
  | { ok: false; code: ScanVerdictRefusalCode; error: string; line?: number }

const VALID_VERDICT_PATTERN = /^VERDICT:[ \t]*(PASS|BLOCKED)[ \t]*$/
const COLUMN_ZERO_VERDICT_PREFIX = /^VERDICT:/
const BULLETED_VERDICT_PATTERN = /^\s*(?:[-*+]|\d+[.)])\s+VERDICT:/
const INDENTED_VERDICT_PATTERN = /^\s+VERDICT:/

function splitLines(text: string): string[] {
  return text.split(/\r\n|\r|\n/)
}

/**
 * Strict column-zero verdict scan of reviewer output. See the module
 * header for the full grammar and refusal precedence.
 */
export function scanVerdict(text: string): ScanVerdictResult {
  if (typeof text !== "string") {
    throw new DoriSdkError("usage", "scanVerdict requires text to be a string", {
      code: "invalid_verdict_text",
      hint: "Pass the reviewer output text as a string.",
    })
  }
  const valid: { verdict: GateVerdict; line: number }[] = []
  let firstBulleted: number | undefined
  let firstIndented: number | undefined
  let firstUnknown: number | undefined

  const lines = splitLines(text)
  for (let index = 0; index < lines.length; index++) {
    const lineText = lines[index] ?? ""
    const lineNumber = index + 1
    if (BULLETED_VERDICT_PATTERN.test(lineText)) {
      firstBulleted ??= lineNumber
      continue
    }
    if (INDENTED_VERDICT_PATTERN.test(lineText)) {
      firstIndented ??= lineNumber
      continue
    }
    const validMatch = VALID_VERDICT_PATTERN.exec(lineText)
    if (validMatch !== null) {
      const value = validMatch[1]
      if (value === "PASS" || value === "BLOCKED") valid.push({ verdict: value, line: lineNumber })
      continue
    }
    if (COLUMN_ZERO_VERDICT_PREFIX.test(lineText)) {
      firstUnknown ??= lineNumber
    }
  }

  if (firstBulleted !== undefined) {
    return {
      ok: false,
      code: "bulleted_verdict",
      error: `bulleted verdict line ${firstBulleted} does not count; the verdict must start at column zero`,
      line: firstBulleted,
    }
  }
  if (firstIndented !== undefined) {
    return {
      ok: false,
      code: "indented_verdict",
      error: `indented verdict line ${firstIndented} does not count; the verdict must start at column zero`,
      line: firstIndented,
    }
  }
  if (firstUnknown !== undefined) {
    return {
      ok: false,
      code: "unknown_verdict_value",
      error: `column-zero verdict line ${firstUnknown} has an unknown value; expected PASS or BLOCKED`,
      line: firstUnknown,
    }
  }
  const only = valid[0]
  if (only === undefined) {
    return {
      ok: false,
      code: "missing_verdict",
      error: "no column-zero VERDICT: PASS or VERDICT: BLOCKED line found",
    }
  }
  if (valid.length > 1) {
    const second = valid[1]
    if (second !== undefined) {
      return second.verdict === only.verdict
        ? {
            ok: false,
            code: "duplicate_verdict",
            error: `multiple identical column-zero verdict lines (lines ${only.line} and ${second.line}); exactly one terminal verdict is required`,
            line: second.line,
          }
        : {
            ok: false,
            code: "conflicting_verdicts",
            error: `multiple column-zero verdict lines with different values (lines ${only.line} and ${second.line}); exactly one terminal verdict is required`,
            line: second.line,
          }
    }
  }
  return { ok: true, verdict: only.verdict, line: only.line }
}

export const DONE_KINDS = ["merged", "closed", "published", "command", "file", "url"] as const
export type DoneKind = (typeof DONE_KINDS)[number]

export interface DoneSignal {
  kind: DoneKind
  spec: string
  raw: string
  line: number
}

export interface DoneContractProblem {
  line: number
  error: string
}

export interface DoneContractParseResult {
  signals: DoneSignal[]
  problems: DoneContractProblem[]
}

const DONE_LINE_PATTERN = /^\s*Done\s*=\s*(.*)$/

/**
 * Parse "Done = <kind>: <spec>" lines. See the module header for the
 * grammar. Non-Done lines are ignored; malformed Done lines become
 * problems, one per line.
 */
export function parseDoneContract(text: string): DoneContractParseResult {
  if (typeof text !== "string") {
    throw new DoriSdkError("usage", "parseDoneContract requires text to be a string", {
      code: "invalid_done_contract_text",
      hint: "Pass the done-contract text as a string.",
    })
  }
  const signals: DoneSignal[] = []
  const problems: DoneContractProblem[] = []

  const lines = splitLines(text)
  for (let index = 0; index < lines.length; index++) {
    const raw = lines[index] ?? ""
    const lineNumber = index + 1
    const match = DONE_LINE_PATTERN.exec(raw)
    if (match === null) continue
    const rest = match[1] ?? ""
    const colon = rest.indexOf(":")
    if (colon < 0) {
      problems.push({
        line: lineNumber,
        error: 'malformed Done line: expected "Done = <kind>: <spec>"',
      })
      continue
    }
    const kindText = rest.slice(0, colon).trim()
    if (kindText === "") {
      problems.push({
        line: lineNumber,
        error: `Done line has an empty kind; expected one of ${DONE_KINDS.join(", ")}`,
      })
      continue
    }
    if (!(DONE_KINDS as readonly string[]).includes(kindText)) {
      problems.push({
        line: lineNumber,
        error: `unknown Done kind "${kindText}"; expected one of ${DONE_KINDS.join(", ")}`,
      })
      continue
    }
    const spec = rest.slice(colon + 1).trim()
    if (spec === "") {
      problems.push({
        line: lineNumber,
        error: `Done ${kindText} line has an empty spec`,
      })
      continue
    }
    signals.push({ kind: kindText as DoneKind, spec, raw, line: lineNumber })
  }

  return { signals, problems }
}

export interface PrStateResult {
  state: string
}

export type PrStatePort = (id: string) => PrStateResult | Promise<PrStateResult>

export interface CommandRunResult {
  exitCode: number
}

export type CommandRunPort = (argv: string[]) => CommandRunResult | Promise<CommandRunResult>

export type FileExistsPort = (path: string) => boolean | Promise<boolean>

export interface UrlFetchResult {
  ok: boolean
  status: number
}

export type UrlFetchPort = (url: string) => UrlFetchResult | Promise<UrlFetchResult>

export interface DoneSignalPorts {
  prState?: PrStatePort
  commandRun?: CommandRunPort
  fileExists?: FileExistsPort
  urlFetch?: UrlFetchPort
}

export interface DoneSignalResult {
  signal: DoneSignal
  ok: boolean
  reason?: string
}

export interface VerifyDoneResult {
  ok: boolean
  results: DoneSignalResult[]
}

const PUBLISHED_URL_PATTERN = /^https?:\/\//i

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function errorMessage(err: unknown): string {
  if (err instanceof Error && err.message.trim() !== "") return err.message
  if (typeof err === "string" && err.trim() !== "") return err
  const text = String(err)
  return text.trim() !== "" && text !== "undefined" && text !== "null" ? text : "unknown error"
}

function passResult(signal: DoneSignal): DoneSignalResult {
  return { signal, ok: true }
}

function failResult(signal: DoneSignal, reason: string): DoneSignalResult {
  return { signal, ok: false, reason }
}

function portFailureResult(signal: DoneSignal, message: string): DoneSignalResult {
  return { signal, ok: false, reason: `port_unavailable: ${message}` }
}

async function evaluatePrSignal(
  signal: DoneSignal,
  ports: DoneSignalPorts,
  acceptedStates: readonly string[],
  expectedLabel: string,
): Promise<DoneSignalResult> {
  const port = ports.prState
  if (typeof port !== "function") return portFailureResult(signal, "prState port is not available")
  let result: unknown
  try {
    result = await port(signal.spec)
  } catch (err) {
    return portFailureResult(signal, errorMessage(err))
  }
  if (!isRecord(result) || typeof result["state"] !== "string" || result["state"] === "") {
    return portFailureResult(signal, "prState port returned a malformed result")
  }
  const state = result["state"]
  if (acceptedStates.includes(state)) return passResult(signal)
  return failResult(signal, `state_mismatch: expected ${expectedLabel}, got "${state}"`)
}

async function evaluateUrlSignal(signal: DoneSignal, ports: DoneSignalPorts): Promise<DoneSignalResult> {
  const port = ports.urlFetch
  if (typeof port !== "function") return portFailureResult(signal, "urlFetch port is not available")
  let result: unknown
  try {
    result = await port(signal.spec)
  } catch (err) {
    return portFailureResult(signal, errorMessage(err))
  }
  if (
    !isRecord(result) ||
    typeof result["ok"] !== "boolean" ||
    typeof result["status"] !== "number" ||
    !Number.isFinite(result["status"])
  ) {
    return portFailureResult(signal, "urlFetch port returned a malformed result")
  }
  if (result["ok"] === true) return passResult(signal)
  return failResult(signal, `url_not_ok: status ${result["status"]}`)
}

async function evaluateCommandSignal(signal: DoneSignal, ports: DoneSignalPorts): Promise<DoneSignalResult> {
  const trimmed = signal.spec.trim()
  const argv = trimmed === "" ? [] : trimmed.split(/\s+/)
  if (argv.length === 0) {
    return failResult(signal, "empty_command: command spec produced no argv tokens")
  }
  const port = ports.commandRun
  if (typeof port !== "function") return portFailureResult(signal, "commandRun port is not available")
  let result: unknown
  try {
    result = await port(argv)
  } catch (err) {
    return portFailureResult(signal, errorMessage(err))
  }
  if (!isRecord(result) || typeof result["exitCode"] !== "number" || !Number.isFinite(result["exitCode"])) {
    return portFailureResult(signal, "commandRun port returned a malformed result")
  }
  if (result["exitCode"] === 0) return passResult(signal)
  return failResult(signal, `command_exit_nonzero: exitCode ${result["exitCode"]}`)
}

async function evaluateFileSignal(signal: DoneSignal, ports: DoneSignalPorts): Promise<DoneSignalResult> {
  const port = ports.fileExists
  if (typeof port !== "function") return portFailureResult(signal, "fileExists port is not available")
  let result: unknown
  try {
    result = await port(signal.spec)
  } catch (err) {
    return portFailureResult(signal, errorMessage(err))
  }
  if (typeof result !== "boolean") {
    return portFailureResult(signal, "fileExists port returned a malformed result")
  }
  if (result === true) return passResult(signal)
  return failResult(signal, `file_not_found: ${signal.spec}`)
}

async function evaluateSignal(signal: DoneSignal, ports: DoneSignalPorts): Promise<DoneSignalResult> {
  if (!(DONE_KINDS as readonly string[]).includes(signal.kind)) {
    return failResult(signal, `unknown_kind: ${String(signal.kind)}`)
  }
  switch (signal.kind) {
    case "merged":
      return evaluatePrSignal(signal, ports, ["merged"], '"merged"')
    case "closed":
      return evaluatePrSignal(signal, ports, ["closed", "merged"], '"closed" or "merged"')
    case "published":
      return PUBLISHED_URL_PATTERN.test(signal.spec)
        ? evaluateUrlSignal(signal, ports)
        : evaluatePrSignal(signal, ports, ["merged"], '"merged"')
    case "command":
      return evaluateCommandSignal(signal, ports)
    case "file":
      return evaluateFileSignal(signal, ports)
    case "url":
      return evaluateUrlSignal(signal, ports)
    default:
      return failResult(signal, `unknown_kind: ${String(signal.kind)}`)
  }
}

/**
 * Verify Done signals live through the injected ports, in order, one port
 * call per signal. See the module header for per-kind semantics and
 * failure reason strings.
 */
export async function verifyDoneSignals(
  signals: readonly DoneSignal[],
  ports: DoneSignalPorts,
): Promise<VerifyDoneResult> {
  if (!Array.isArray(signals)) {
    throw new DoriSdkError("usage", "verifyDoneSignals requires signals to be an array", {
      code: "invalid_done_signals",
      hint: "Pass the Done signals from parseDoneContract as an array.",
    })
  }
  const effectivePorts: DoneSignalPorts = ports ?? {}
  const results: DoneSignalResult[] = []
  for (const signal of signals) {
    results.push(await evaluateSignal(signal, effectivePorts))
  }
  return { ok: results.every((result) => result.ok), results }
}

export const RECEIPT_PR_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
export const RECEIPT_HEAD_SHA_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

export interface ReceiptCheck {
  name: string
  state: string
}

export interface GateReceipt {
  pr: string
  headSha: string
  checks: ReceiptCheck[]
  verdict: GateVerdict
  createdAt: string
}

export interface MakeReceiptInput {
  pr: string
  headSha: string
  checks: readonly ReceiptCheck[]
  verdict: GateVerdict
  at?: string | number | Date
}

function assertReceiptPr(pr: unknown): string {
  if (typeof pr !== "string" || pr.includes("..") || !RECEIPT_PR_PATTERN.test(pr)) {
    throw new DoriSdkError(
      "usage",
      "receipt pr is invalid: expected 1 to 64 filename-safe characters matching [A-Za-z0-9][A-Za-z0-9._-]* with no .. segment",
      {
        code: "invalid_receipt_pr",
        hint: "Pass the PR number or id as a single filename-safe segment without slashes, spaces, or @.",
      },
    )
  }
  return pr
}

function assertReceiptHeadSha(headSha: unknown): string {
  if (typeof headSha !== "string" || headSha.includes("..") || !RECEIPT_HEAD_SHA_PATTERN.test(headSha)) {
    throw new DoriSdkError(
      "usage",
      "receipt headSha is invalid: expected 1 to 128 filename-safe characters matching [A-Za-z0-9][A-Za-z0-9._-]* with no .. segment",
      {
        code: "invalid_receipt_head_sha",
        hint: "Pass the exact PR head as a single filename-safe segment without slashes, spaces, or @.",
      },
    )
  }
  return headSha
}

function normalizeReceiptAt(at: string | number | Date | undefined): string {
  if (at === undefined) return new Date().toISOString()
  let time: number
  if (at instanceof Date) {
    time = at.getTime()
  } else if (typeof at === "number") {
    time = at
  } else if (typeof at === "string") {
    if (at.trim() === "") {
      throw new DoriSdkError("usage", "receipt at is invalid: expected an epoch_ms number, a date string, or a Date", {
        code: "invalid_receipt_at",
        hint: "Pass at as epoch milliseconds, an ISO date string, or a Date, or omit it for now.",
      })
    }
    time = new Date(at).getTime()
  } else {
    throw new DoriSdkError("usage", "receipt at is invalid: expected an epoch_ms number, a date string, or a Date", {
      code: "invalid_receipt_at",
      hint: "Pass at as epoch milliseconds, an ISO date string, or a Date, or omit it for now.",
    })
  }
  if (!Number.isFinite(time) || Number.isNaN(new Date(time).getTime())) {
    throw new DoriSdkError("usage", "receipt at is invalid: expected a finite, valid time", {
      code: "invalid_receipt_at",
      hint: "Pass at as epoch milliseconds, an ISO date string, or a Date, or omit it for now.",
    })
  }
  return new Date(time).toISOString()
}

/**
 * Build a gate receipt record. Throws DoriSdkError (kind "usage") on
 * invalid pr, headSha, checks, verdict, or at. See the module header.
 */
export function makeReceipt(input: MakeReceiptInput): GateReceipt {
  if (!isRecord(input)) {
    throw new DoriSdkError("usage", "makeReceipt requires an input object", {
      code: "invalid_receipt_input",
      hint: "Pass { pr, headSha, checks, verdict, at? } to makeReceipt.",
    })
  }
  const pr = assertReceiptPr(input.pr)
  const headSha = assertReceiptHeadSha(input.headSha)
  if (!(GATE_VERDICTS as readonly string[]).includes(input.verdict)) {
    throw new DoriSdkError("usage", 'receipt verdict is invalid: expected "PASS" or "BLOCKED"', {
      code: "invalid_receipt_verdict",
      hint: 'Pass verdict as "PASS" or "BLOCKED".',
    })
  }
  if (!Array.isArray(input.checks)) {
    throw new DoriSdkError("usage", "receipt checks are invalid: expected an array of { name, state } records", {
      code: "invalid_receipt_check",
      hint: "Pass checks as an array of records with non-empty name and state strings.",
    })
  }
  const checks: ReceiptCheck[] = []
  for (let index = 0; index < input.checks.length; index++) {
    const entry = input.checks[index]
    if (
      !isRecord(entry) ||
      typeof entry["name"] !== "string" ||
      entry["name"].trim() === "" ||
      typeof entry["state"] !== "string" ||
      entry["state"].trim() === ""
    ) {
      throw new DoriSdkError("usage", `receipt check at index ${index} is invalid: name and state must be non-empty strings`, {
        code: "invalid_receipt_check",
        hint: "Pass every check with a non-empty name and a non-empty state.",
      })
    }
    checks.push({ name: entry["name"].trim(), state: entry["state"].trim() })
  }
  return {
    pr,
    headSha,
    checks,
    verdict: input.verdict,
    createdAt: normalizeReceiptAt(input.at),
  }
}

/** Exact string match of a receipt head against a candidate head. Never throws. */
export function receiptMatchesHead(receipt: GateReceipt, headSha: string): boolean {
  if (receipt === null || typeof receipt !== "object" || typeof headSha !== "string") return false
  return receipt.headSha === headSha
}

/**
 * Receipt file path under the kernel dataDir root:
 * join(dataDir, "dori", "receipts", "<pr>@<headSha>.json").
 * Throws DoriSdkError (kind "usage") on an empty dataDir or an unsafe
 * pr or headSha segment.
 */
export function receiptPathFor(dataDir: string, pr: string, headSha: string): string {
  if (typeof dataDir !== "string" || dataDir.trim() === "") {
    throw new DoriSdkError("usage", "receiptPathFor requires a non-empty dataDir", {
      code: "invalid_receipt_data_dir",
      hint: "Pass the kernel dataDir root directory path.",
    })
  }
  const validPr = assertReceiptPr(pr)
  const validHeadSha = assertReceiptHeadSha(headSha)
  return join(dataDir, "dori", "receipts", `${validPr}@${validHeadSha}.json`)
}
