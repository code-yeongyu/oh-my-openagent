import { chmod, mkdir, writeFile } from "@oh-my-opencode/memory-core/fs"
import {
  getProcessStartIdentity,
  loadFactsPersona,
  redactSecretLikeMaterial,
  serializeFactsPayload,
  type ConsentExchange,
  type FactsPayload,
} from "@oh-my-opencode/memory-core"
import { join } from "node:path"

import { resolveAgentHome } from "../agent-home/resolve-agent-home"
import {
  runInProcessMemoryChild,
  type InProcessMemoryChildState,
  type MemoryChildResult,
  type StartChildInput,
} from "./in-process-memory-child"
import { createFactsRecordTool, FACTS_RECORD_TOOL_NAME, journalExchanges } from "./facts-record-tool"
import type { FactsAgreementTool } from "./facts-agreement-tool"
import { FACTS_AGREEMENT_TOOL_NAME, FACTS_AGREEMENTS_FILENAME, type AgreementCapacity } from "./facts-agreements"
import type { FactsQueuedKey } from "./facts-failure-recording"
import { type ReflectionModelCandidate, type ReflectionModelResolution } from "./worker/resolve-model"
import type { ChildModelRegistry } from "@oh-my-opencode/senpi-task"
import { childModelChainSpec } from "./memory-child-model-chain"
import { updateRunLedger, writeRunJsonAtomic, type RunOutcome } from "./worker/run-artifacts"
import type { FactsExtractorRunnerOptions } from "./facts-runner-types"
import {
  admitOversizedFacts,
  childRequestFits,
  FACTS_RECORD_BYTES,
  FACTS_RECORD_LIMIT,
  factsPrompt,
} from "./facts-oversized-budget"
import { createOversizedFactsGuard } from "./facts-oversized-child"

type ResolvedChildModel = NonNullable<StartChildInput["model"]>

type FactsInProcessLaunchInput = {
  readonly runId: string
  readonly runDir: string
  /** The identity's stable child work dir (`MemoryIdentityPaths.childWork`), used as the child's cwd. */
  readonly childWorkDir: string
  readonly transcripts?: string
  /** A conversation batch, or text that is already the extractor's input (onboarding's session digests). */
  readonly payload: FactsPayload | string
  readonly agreementCapacity?: AgreementCapacity | undefined
  readonly oversized?: boolean
  /** Caps on this run's `record_fact` tool calls; `onCall` sees every call. */
  readonly recordLimits?: { readonly maxCalls: number; readonly onCall: () => void }
  readonly resolution: Extract<ReflectionModelResolution, { readonly kind: "resolved" }>
  readonly modelRegistry?: ReturnType<FactsExtractorRunnerOptions["resolveModelRegistry"]>
  readonly options: Pick<FactsExtractorRunnerOptions, "createRunner" | "createSession" | "logger">
  readonly env: NodeJS.ProcessEnv
  readonly configSources: readonly { readonly path: string; readonly exists: boolean }[]
  readonly batchId: string
  readonly queued: readonly FactsQueuedKey[]
  readonly launchedAt: number
  readonly deadlineMs: number
  readonly onState?: (state: InProcessMemoryChildState) => void
}

export async function launchFactsInProcess(input: FactsInProcessLaunchInput): Promise<boolean> {
  const registry = input.modelRegistry
  const taskRuntime = await import("#omo-task-runtime")
  const candidates = [
    {
      model: input.resolution.model,
      ...(input.resolution.thinking === undefined ? {} : { thinking: input.resolution.thinking }),
    },
    ...(input.oversized === true ? [] : input.resolution.fallbacks),
  ].filter((candidate) => {
    if (typeof input.payload === "string" || !isModelFinder(registry)) return true
    const model = taskRuntime.findModelReference<ResolvedChildModel>(registry, candidate.model)
    return childRequestFits(input.payload, model) !== false
  })
  // Onboarding digests have no proposal and reply turns.
  const exchanges =
    typeof input.payload === "string" || !input.transcripts
      ? []
      : await journalExchanges(input.payload, input.transcripts)
  const tried: string[] = []
  for (const [index, candidate] of candidates.entries()) {
    const attempt = index + 1
    tried.push(candidate.model)
    const model =
      registry === undefined || !isModelFinder(registry)
        ? undefined
        : taskRuntime.findModelReference<ResolvedChildModel>(registry, candidate.model)
    if (registry === undefined || model === undefined || model === null) {
      input.options.logger?.warn("facts model candidate skipped because it is not visible in the live registry", {
        model: candidate.model,
        attempt,
      })
      continue
    }
    const result = await launchCandidate(input, candidate, model, attempt, candidates.slice(index + 1), exchanges)
    if (result.status === "completed") return false
    if (result.cause === "cancelled") return true
    if (result.cause !== "session_create_failed") return false
  }
  throw new Error(
    `No facts model candidate launched; tried: ${tried.length === 0 ? candidates.map((candidate) => candidate.model).join(", ") : tried.join(", ")}`,
  )
}

async function launchCandidate(
  input: FactsInProcessLaunchInput,
  candidate: ReflectionModelCandidate,
  model: ResolvedChildModel,
  attempt: number,
  fallbacks: readonly ReflectionModelCandidate[],
  exchanges: readonly ConsentExchange[],
): Promise<MemoryChildResult> {
  const payload =
    typeof input.payload === "string" ? input.payload : { ...input.payload, agreementEventVersion: 2 as const }
  const payloadText = typeof payload === "string" ? payload : serializeFactsPayload(payload)
  const payloadPath = join(input.runDir, "facts-payload.json")
  const extractionPath = join(input.runDir, "extraction.jsonl")
  const agreementsPath = join(input.runDir, FACTS_AGREEMENTS_FILENAME)
  const state: InProcessMemoryChildState = { cancelled: false }
  if (input.oversized === true && (typeof input.payload === "string" || !admitOversizedFacts(input.payload, model))) {
    throw new Error("oversized facts input does not fit the pinned model budget")
  }
  const guard =
    input.oversized !== true
      ? undefined
      : createOversizedFactsGuard({
          model,
          ...(input.options.createSession === undefined ? {} : { createSession: input.options.createSession }),
          onFailure: (reason) => {
            tool.deactivate()
            input.options.logger?.warn("oversized facts run refused", { runId: input.runId, reason })
          },
        })
  const tool = createFactsRecordTool({
    extractionPath,
    state,
    exchanges,
    ...(guard === undefined
      ? {}
      : { maxBytes: FACTS_RECORD_BYTES, maxRecords: FACTS_RECORD_LIMIT, onFailure: guard.fail }),
    ...(input.recordLimits === undefined ? {} : input.recordLimits),
  })
  const known = typeof input.payload === "string" ? undefined : input.payload.agreements
  const agreementTool =
    known === undefined || typeof payload === "string"
      ? undefined
      : (await import("#omo-memory-commands-runtime")).createFactsAgreementTool({
          extractionPath: agreementsPath,
          capacity: input.agreementCapacity,
          state,
          payload: payloadForAgreements(payloadText, payload),
          ...(guard === undefined ? {} : { onFailure: guard.fail }),
        })
  const createSession = guard?.createSession ?? input.options.createSession
  input.onState?.(state)
  let result = await runInProcessMemoryChild({
    runId: input.runId,
    deadlineMs: input.deadlineMs,
    state,
    logger: input.options.logger,
    ...(input.options.createRunner === undefined ? {} : { createRunner: input.options.createRunner }),
    ...(createSession === undefined ? {} : { createSession }),
    setup: async () => {
      await mkdir(input.childWorkDir, { recursive: true })
      await chmod(payloadPath, 0o600).catch((error: unknown) => {
        if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error
      })
      await writeFile(payloadPath, payloadText, { encoding: "utf8", mode: 0o600 })
      await chmod(payloadPath, 0o400)
      if (typeof payload !== "string") {
        // Keep the preceding id for subjects and the assistant’s words for consent verification.
        const leads = payload.entries.flatMap(({ sessionId, conversationId, entries, lead }) => {
          const reply = entries[0]
          if (!lead || reply?.kind !== "user" || reply.previous_message_id !== lead.source_message_id) return []
          const { kind, source_message_id, source_line_id, captured_at } = lead
          const proposal =
            kind === "assistant"
              ? { ...lead, text: redactSecretLikeMaterial(lead.text) }
              : { kind, source_message_id, source_line_id, captured_at, text: "" }
          return [{ sessionId, conversationId, replyId: reply.source_message_id, lead: proposal }]
        })
        if (leads.length) await writeRunJsonAtomic(join(input.runDir, "facts-leads.json"), leads)
      }
      await writeFile(extractionPath, "", { encoding: "utf8", mode: 0o600 })
      if (agreementTool !== undefined) await writeFile(agreementsPath, "", { encoding: "utf8", mode: 0o600 })
      await updateRunLedger(join(input.runDir, "ledger.json"), {
        attempt,
        model: candidate.model,
        ...(candidate.thinking === undefined ? {} : { thinking: candidate.thinking }),
        pid: process.pid,
        processStart: await getProcessStartIdentity(process.pid),
        // childPid is intentionally absent: this run is owned by the parent process. Reconciliation
        // therefore treats a missing child identity as unknown liveness and abandons, not fails.
      })
    },
    buildStart: () => buildStart(input, candidate, model, fallbacks, payloadText, tool, agreementTool),
    onHandle: () => undefined,
    ...(input.onState === undefined ? {} : { onState: input.onState }),
  })
  if (result.status === "failed" && result.cause === "cancelled") {
    tool.deactivate()
    agreementTool?.deactivate()
    return result
  }
  if (result.status === "completed" && guard !== undefined && !guard.succeeded())
    result = { status: "failed", cause: "child_failed" }
  const timedOut = result.status === "failed" && result.cause === "deadline"
  const outcome: RunOutcome = timedOut
    ? {
        version: 1,
        runId: input.runId,
        attempt,
        finishedAt: new Date().toISOString(),
        childExit: { code: null, signal: null },
        timedOut: true,
      }
    : {
        version: 1,
        runId: input.runId,
        attempt,
        finishedAt: new Date().toISOString(),
        childExit: { code: result.status === "completed" ? 0 : 1, signal: null },
        timedOut: false,
      }
  await writeRunJsonAtomic(join(input.runDir, "outcome.json"), outcome)
  tool.deactivate()
  agreementTool?.deactivate()
  return result
}

function buildStart(
  input: FactsInProcessLaunchInput,
  candidate: ReflectionModelCandidate,
  model: ResolvedChildModel,
  fallbacks: readonly ReflectionModelCandidate[],
  payloadText: string,
  tool: ReturnType<typeof createFactsRecordTool>,
  agreementTool: FactsAgreementTool | undefined,
): StartChildInput {
  const childRegistry = isChildModelRegistry(input.modelRegistry) ? input.modelRegistry : undefined
  const ownTools =
    agreementTool === undefined ? [FACTS_RECORD_TOOL_NAME] : [FACTS_RECORD_TOOL_NAME, FACTS_AGREEMENT_TOOL_NAME]
  return {
    taskId: `facts-${input.runId}`,
    // One stable, pre-created cwd and no persisted session: a background run leaves no session record or new
    // folder-trust decision in any harness (senpi#8850). Run artifacts still live in runDir.
    cwd: input.childWorkDir,
    sessionDir: input.runDir,
    ephemeralSession: true,
    agentDir: resolveAgentHome({ env: input.env }),
    modelRegistry: childRegistry,
    model,
    ...childModelChainSpec({ model: candidate.model, fallbacks }),
    ...(input.oversized === true ? { retry: { maxRetries: 0 } } : {}),
    ...(candidate.thinking === undefined ? {} : { thinkingLevel: candidate.thinking }),
    toolAllowlist: ownTools,
    memberScopedTools: agreementTool === undefined ? [tool] : [tool, agreementTool],
    depth: 1,
    parentSessionId: `facts-${input.runId}`,
    rootSessionId: `facts-${input.runId}`,
    ownApprovalMode: { allowTools: ownTools },
    systemPrompt: loadFactsPersona(),
    promptEnvelope: "bare",
    completion: "turn",
    prompt: factsPrompt(payloadText),
  }
}

function isModelFinder(
  value: unknown,
): value is { readonly find: (provider: string, modelId: string) => ResolvedChildModel | undefined } {
  return value !== null && typeof value === "object" && "find" in value && typeof value.find === "function"
}

function isChildModelRegistry(value: unknown): value is ChildModelRegistry {
  return (
    value !== null &&
    typeof value === "object" &&
    "getProviderAuth" in value &&
    typeof value.getProviderAuth === "function"
  )
}

// Check the same masked words the parent will read. A private lead can only supply a subject.
function payloadForAgreements(text: string, original: FactsPayload): FactsPayload {
  const payload: FactsPayload = JSON.parse(text)
  const entries = payload.entries.map((entry, index) => {
    const lead = original.entries[index]?.lead
    const reply = entry.entries[0]
    return lead && reply?.kind === "user" && reply.previous_message_id === lead.source_message_id
      ? { ...entry, lead }
      : entry
  })
  return { ...payload, entries }
}
