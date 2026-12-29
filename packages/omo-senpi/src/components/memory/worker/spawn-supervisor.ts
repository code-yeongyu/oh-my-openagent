import { createLedgerDeadlineReader } from "./ledger-deadline-reader"
import { spawn } from "node:child_process"
import { closeSync, existsSync, openSync, readFileSync } from "@oh-my-opencode/memory-core/fs"
import { mkdir } from "@oh-my-opencode/memory-core/fs"
import { dirname, join } from "node:path"

import { childFailureCause, FAILURE_CAUSE_MAX_CHARS } from "./failure-detail"

import {
  readRunJson,
  readRunTextTail,
  runOutcomeMatchesLedger,
  updateRunLedger,
  writeRunJsonAtomic,
  writeRunTextAtomic,
  type RunLaunchManifest,
  type RunOutcome,
} from "./run-artifacts"
import { emitMemoryReceipt, runReceipt, type ReceiptWarn, type RunReceiptLedger } from "../receipts-port"
import { requireRunMetadata } from "./spawn-metadata"
import { describeReflectionLauncher, isReflectionHostStopping, REFLECTION_HOST_STOPPING } from "./launcher-identity"
import { waitForRunCompletion } from "./run-sentinel"
import { defaultSupervisorPath, definedEnvironment, isNodeSignal, readTail } from "./spawn-supervisor-support"
import type { ReflectionChildResult, ReflectionSandbox, ReflectionSpawnArgs } from "./spawn-types"

/** Prefix of the error the launcher sees when the supervisor exits without a complete outcome. */
export const SUPERVISOR_EXIT_PREFIX = "memory run supervisor exited with"

const DEFAULT_GRACE_MS = 5_000
const DEFAULT_MAX_OUTPUT_BYTES = 64 * 1024
// Read before sealing: a bounded tail can start in the middle of the retained error line.
// UTF-8 can use four bytes per character. The lookback remains bounded even for noisy output.
const SUPERVISOR_CAUSE_READ_SLACK_BYTES = FAILURE_CAUSE_MAX_CHARS * 4 + 16
// Publication can still be waiting for the terminal gate after the child deadline expires.
// Keep the parent alive for one additional default grace window so the durable outcome can land.
const OUTCOME_PUBLICATION_MARGIN_MS = 5_000

async function supervisorFailureMessage(message: string, path: string, maxBytes: number): Promise<string> {
  try {
    const stderr = await readRunTextTail(path, maxBytes + SUPERVISOR_CAUSE_READ_SLACK_BYTES)
    const cause = childFailureCause(stderr, { structuredOnly: true })
    return cause === undefined ? message : `${message}: ${cause}`
  } catch {
    // Diagnostic I/O must not replace the supervisor status used by worktree recovery.
    return message
  }
}

async function boundSupervisorStderr(path: string, maxBytes: number): Promise<void> {
  try {
    await writeRunTextAtomic(path, await readRunTextTail(path, maxBytes))
  } catch {
    // Preserve the primary failure even if the diagnostic artifact cannot be sealed.
    return
  }
}

export async function runReflectionChild(
  spawnArgs: ReflectionSpawnArgs,
  options: {
    readonly terminationGraceMs?: number
    readonly maxOutputBytes?: number
    readonly sandbox?: ReflectionSandbox
    readonly supervisorPath?: string
    readonly now?: () => number
    readonly receiptsDir?: string
    readonly receiptWarn?: ReceiptWarn
  },
): Promise<ReflectionChildResult> {
  const graceMs = options.terminationGraceMs ?? DEFAULT_GRACE_MS
  const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES
  if (graceMs < 0 || maxOutputBytes <= 0) throw new TypeError("reflection spawn limits are invalid")

  const prepared = options.sandbox === undefined ? spawnArgs : await options.sandbox(spawnArgs)
  const metadata = requireRunMetadata(prepared)
  const launchedAt = (options.now ?? Date.now)()
  if (!Number.isFinite(prepared.hardDeadlineAt) || prepared.hardDeadlineAt <= 0) {
    throw new TypeError("reflection deadline must be positive")
  }
  return runSupervisedChild({
    runDir: prepared.paths.sessionDir,
    runId: metadata.runId,
    kind: metadata.kind,
    command: prepared.command,
    args: prepared.args,
    cwd: prepared.cwd,
    env: prepared.env,
    attempt: prepared.attempt,
    model: prepared.model,
    thinking: prepared.thinking,
    nextAttempt: prepared.nextAttempt,
    hardDeadlineAt: prepared.hardDeadlineAt,
    queuedAt: launchedAt,
    memoryRoot: prepared.memoryRoot ?? dirname(dirname(dirname(metadata.worktree.parent.dir))),
    maxConcurrentRuns: prepared.maxConcurrentRuns,
    terminationGraceMs: graceMs,
    maxOutputBytes,
    supervisorPath: options.supervisorPath,
    ...(options.receiptsDir === undefined ? {} : { receiptsDir: options.receiptsDir }),
    ...(options.receiptWarn === undefined ? {} : { receiptWarn: options.receiptWarn }),
    ledger: {
      version: 1,
      runId: metadata.runId,
      kind: metadata.kind,
      category: prepared.category,
      conversationIds: prepared.conversationIds,
      trigger: metadata.trigger,
      ...(metadata.kind === "dream" ? { origin: metadata.origin } : {}),
      startedAt: new Date(launchedAt).toISOString(),
      attempt: prepared.attempt,
      model: prepared.model,
      ...(prepared.thinking === undefined ? {} : { thinking: prepared.thinking }),
      hardDeadlineAt: prepared.hardDeadlineAt,
      terminationGraceMs: graceMs,
      deadlineAt: prepared.hardDeadlineAt + graceMs,
      mergePolicy: metadata.mergePolicy,
      ...(metadata.targetDoc === undefined ? {} : { targetDoc: metadata.targetDoc }),
      ...(metadata.systemTokenBudget === undefined ? {} : { systemTokenBudget: metadata.systemTokenBudget }),
      ...(metadata.systemTokenTarget === undefined ? {} : { systemTokenTarget: metadata.systemTokenTarget }),
      worktreeDir: metadata.worktree.dir,
      worktreeBranch: metadata.worktree.branch,
      baseSha: metadata.worktree.baseSha,
      gitFilePath: metadata.worktree.gitFilePath,
      gitFileSnapshot: metadata.worktree.gitFileSnapshot,
      commonConfigPath: metadata.worktree.commonConfigPath,
      commonConfigSnapshot: metadata.worktree.commonConfigSnapshot,
      launcher: describeReflectionLauncher({
        env: prepared.env,
        execPath: process.execPath,
        pid: process.pid,
      }),
    },
  })
}

async function runSupervisedChild(input: {
  readonly runDir: string
  readonly runId: string
  readonly attempt: number
  readonly model: string
  readonly thinking?: string
  readonly nextAttempt?: RunLaunchManifest["nextAttempt"]
  readonly kind: "reflection" | "dream"
  readonly command: string
  readonly args: readonly string[]
  readonly cwd: string
  readonly env: NodeJS.ProcessEnv
  readonly hardDeadlineAt: number
  readonly queuedAt: number
  readonly memoryRoot: string
  readonly maxConcurrentRuns?: number
  readonly terminationGraceMs: number
  readonly maxOutputBytes: number
  readonly supervisorPath?: string
  readonly ledger: Readonly<Record<string, unknown>>
  readonly receiptsDir?: string
  readonly receiptWarn?: ReceiptWarn
}): Promise<ReflectionChildResult> {
  await mkdir(input.runDir, { recursive: true, mode: 0o700 })
  const stdoutPath = join(input.runDir, "child-stdout.log")
  const stderrPath = join(input.runDir, "child-stderr.log")
  const supervisorStderrPath = join(input.runDir, "supervisor-stderr.log")
  const launch: RunLaunchManifest = {
    version: 1,
    runId: input.runId,
    attempt: input.attempt,
    nextAttempt: input.nextAttempt,
    kind: input.kind,
    command: input.command,
    args: [...input.args],
    cwd: input.cwd,
    env: definedEnvironment(input.env),
    hardDeadlineAt: input.hardDeadlineAt,
    queuedAt: input.queuedAt,
    memoryRoot: input.memoryRoot,
    maxConcurrentRuns: input.maxConcurrentRuns,
    terminationGraceMs: input.terminationGraceMs,
    maxOutputBytes: input.maxOutputBytes,
    stdoutPath,
    stderrPath,
  }
  const ledger = {
    ...input.ledger,
    attempt: input.attempt,
    model: input.model,
    ...(input.thinking === undefined ? {} : { thinking: input.thinking }),
    launching: true,
    queued: true,
    hardDeadlineAt: input.hardDeadlineAt,
    deadlineAt: input.hardDeadlineAt + input.terminationGraceMs,
  }
  const ledgerPath = join(input.runDir, "ledger.json")
  await writeRunJsonAtomic(ledgerPath, ledger)
  await writeRunJsonAtomic(join(input.runDir, "launch.json"), launch)

  // Reservation, sandbox preparation and artifact writes can all race a host teardown.
  // Read the host, not the sandbox's child environment, after the final preparation await.
  if (isReflectionHostStopping(process.env)) {
    const detail = "memory reflection launch refused: RPC host is stopping"
    await updateRunLedger(ledgerPath, {
      launching: false,
      queued: false,
      finalizeOutcome: "failed",
      finalizeReason: REFLECTION_HOST_STOPPING,
      finalizeDetail: detail,
    })
    throw new Error(detail)
  }
  const supervisorStderrFd = openSync(supervisorStderrPath, "w", 0o600)
  let supervisor: ReturnType<typeof spawn>
  try {
    supervisor = spawn(process.execPath, [input.supervisorPath ?? defaultSupervisorPath(), input.runDir], {
      // The runtime reads its own configuration from the folder it starts in, so a helper starts in omo's.
      cwd: input.runDir,
      env: { ...process.env, ...input.env, BUN_BE_BUN: "1" },
      detached: true,
      stdio: ["ignore", "ignore", supervisorStderrFd],
      // win32 gives a detached child its own console, which flashes an empty terminal window on the
      // user's desktop for every reflection run. CREATE_NO_WINDOW keeps the detachment, drops the window.
      windowsHide: true,
    })
  } finally {
    closeSync(supervisorStderrFd)
  }
  supervisor.unref()
  const outcomePath = join(input.runDir, "outcome.json")
  const launchPath = join(input.runDir, "launch.json")
  const publishingPath = join(input.runDir, "publishing.json")
  const hasCompleteOutcome = () => {
    // Publication writes the outcome before launch cleanup; publishing.json proves that the
    // surviving launch marker is an in-flight publication, not an incomplete outcome.
    if (!existsSync(outcomePath) || (existsSync(launchPath) && !existsSync(publishingPath))) return false
    try {
      return runOutcomeMatchesLedger(ledger, JSON.parse(readFileSync(outcomePath, "utf8")) as RunOutcome)
    } catch {
      return false
    }
  }
  const outcomeWait = new AbortController()
  type RunCompletion =
    | { readonly kind: "error"; readonly error: Error }
    | {
        readonly kind: "close"
        readonly exit: { readonly code: number | null; readonly signal: NodeJS.Signals | null }
      }
    | { readonly kind: "outcome"; readonly result: "present" | "timeout" }
  let settle: (completion: RunCompletion) => void = () => {}
  const completion = new Promise<RunCompletion>((resolve) => {
    let settled = false
    settle = (result) => {
      if (settled) return
      settled = true
      resolve(result)
    }
  })
  const onError = (error: Error) => settle({ kind: "error", error })
  const onClose = (code: number | null, signal: NodeJS.Signals | null) => {
    settle({ kind: "close", exit: { code, signal } })
  }
  // Subscribed before the first await: a supervisor that exits during the launch receipt write has
  // already emitted `close`, and a listener attached afterwards would wait for an outcome it cannot publish.
  supervisor.once("error", onError)
  supervisor.once("close", onClose)
  if (input.receiptsDir !== undefined && input.attempt === 1) {
    await emitMemoryReceipt(
      input.receiptsDir,
      runReceipt(launchedRun(input.ledger), "launched"),
      undefined,
      input.receiptWarn,
    )
  }
  void waitForRunCompletion(
    outcomePath,
    launchPath,
    hasCompleteOutcome,
    createLedgerDeadlineReader(input.runDir, OUTCOME_PUBLICATION_MARGIN_MS),
    Date.now,
    outcomeWait.signal,
  ).then((result) => settle({ kind: "outcome", result }))
  const result = await completion.finally(() => {
    outcomeWait.abort()
    supervisor.off("error", onError)
    supervisor.off("close", onClose)
  })
  if (result.kind === "error" && !hasCompleteOutcome()) {
    result.error.message = await supervisorFailureMessage(
      result.error.message,
      supervisorStderrPath,
      input.maxOutputBytes,
    )
    throw result.error
  }
  if (result.kind === "close" && !hasCompleteOutcome()) {
    // Read the cause before sealing the log: the bounded tail can slice the error line's prefix.
    const message = await supervisorFailureMessage(
      `${SUPERVISOR_EXIT_PREFIX} ${result.exit.code ?? result.exit.signal ?? "unknown status"}`,
      supervisorStderrPath,
      input.maxOutputBytes,
    )
    await boundSupervisorStderr(supervisorStderrPath, input.maxOutputBytes)
    throw new Error(message)
  }
  if (result.kind === "outcome" && result.result === "timeout") {
    // The detached supervisor may still be writing. Do not replace its open stderr inode.
    throw new Error(
      await supervisorFailureMessage(
        "memory run supervisor did not publish an outcome before its deadline",
        supervisorStderrPath,
        input.maxOutputBytes,
      ),
    )
  }
  const outcome = await readRunJson<RunOutcome>(outcomePath)
  if (!runOutcomeMatchesLedger(ledger, outcome)) {
    throw new Error(`memory run outcome attempt ${outcome.attempt ?? "legacy"} does not match attempt ${input.attempt}`)
  }
  return {
    code: outcome.childExit.code,
    signal: isNodeSignal(outcome.childExit.signal) ? outcome.childExit.signal : null,
    stdout: readTail(stdoutPath, input.maxOutputBytes),
    stderr: readTail(stderrPath, input.maxOutputBytes),
    timedOut: outcome.timedOut,
  }
}

function launchedRun(ledger: Readonly<Record<string, unknown>>): RunReceiptLedger {
  return {
    kind: ledger.kind === "dream" ? "dream" : "reflection",
    runId: String(ledger.runId),
    trigger: String(ledger.trigger),
    ...(typeof ledger.origin === "string" ? { origin: ledger.origin } : {}),
    startedAt: String(ledger.startedAt),
  }
}
