// Sidecar entry for the memory slash-command handlers, bundled as extensions/omo-memory-commands.js and
// imported through `#omo-memory-commands-runtime` on the first invocation of any of them (see
// runtime-loader.ts). Each command module still owns its registration; this module runs that
// registration against a capturing port and hands back the handler it registered.

import { registerAgreementsCommand } from "./agreements"
import { registerDreamCommand } from "./dream"
import { registerFactsCommand } from "./facts"
import { registerInitCommand } from "./init"
import type { LazyMemoryCommandName, MemoryCommandPort } from "./metadata"
import { registerMemoryCommand } from "./memory"
import { registerMemoryRepositoryCommand } from "./memory-repository"
import { registerRecompileCommand } from "./recompile"
import { registerReflectCommand } from "./reflect"
import { registerRememberCommand } from "./remember"
import { registerSearchCommand } from "./search"
import { registerSleeptimeCommand } from "./sleeptime"
import type { MemoryCommandContext, MemoryCommandDeps, MemoryCommandHandler } from "./types"

// Load the extractor, its tools and receipt verification together only for a launch or finalization.
export * as factsRun from "../facts-run-runtime"
// Applying and finishing a facts batch happens only after an extraction, so the entry bundle loads it from here.
export { auditMemoryRepo, applyFactsUnderLock } from "@oh-my-opencode/memory-core"
// Dream conversation loading and selection run only when a dream fires, so the entry bundle loads them from here.
export { computeUnreflectedVolumeFast, loadConversations, selectLoadedConversations } from "../dream-selector"
export { notesUnchangedSincePutBack } from "../dream-put-back-hold"
// The background maintenance pass runs runtime retention and the host sweep only when one is due, so the entry bundle loads them from here.
export { retentionResumePending, runMaintenanceHostSweep, runMaintenanceRetention } from "../memory-retention-pass"
// The stale reflection-lock reaper runs once per session on the first settled turn, on a stuck holder, and from
// /doctor fix, so the entry bundle loads it from here.
export { formatStaleLockFixLines, reclaimDeadOwnerLocks, runStaleLockReaper } from "@oh-my-opencode/memory-core"
// The plugin maps memory-core's #memory-completion-links here for completion checks
// and dream budget history. Both stay out of the startup bundle.
export {
  applyLinkRepair,
  calculatePrivateProposal,
  screenEntries,
  installed,
  publicationMarker,
  resumePublication,
  resumeRepository,
  healStrandedMerge,
  mergeValidatedTip,
  dreamBudget,
  findLinkedRemovals,
  findProtectedNotes,
  findSecretLikeFailures,
  findShrunkNotes,
  isStaleDream,
  recognizeLinkRepair,
  squashWithoutPaths,
} from "@oh-my-opencode/memory-core/completion-links"
export { readLedger, ended, agreementModelText } from "@oh-my-opencode/memory-core"
export { displayLine } from "./types"
export { deliverNotices } from "../agreement-delivery"
export { reserveQuestions, retryQuestionReceipt } from "../reserve-questions"
export { createFactsAgreementTool } from "../facts-agreement-tool"
export { committedSystemProjection, estimateSystemTokens } from "./tokens"
export { checkpointNoChanges, resolveFinalizationDecision, validateChildEdits } from "../worker/run-finalization-git"
export { setAsideStaleQueue } from "../worker/run-reconciliation-stale-queue"
export { validateSystemBudget, writeSystemTokenEstimate } from "../worker/system-budget"
export { deliverDreamBudgetNotice } from "../dream-budget-delivery"
// Older entry bundles still request the guard directly.
export { writeChildWriteConfinement } from "../worker/child-write-confinement"
export { prepareSpawnFiles } from "../worker/spawn-files"

type CommandRegistrar = (pi: MemoryCommandPort, deps: MemoryCommandDeps) => void

const REGISTRARS: Readonly<Record<LazyMemoryCommandName, CommandRegistrar>> = {
  memory: registerMemoryCommand,
  remember: registerRememberCommand,
  init: registerInitCommand,
  recompile: registerRecompileCommand,
  "memory-repository": registerMemoryRepositoryCommand,
  sleeptime: registerSleeptimeCommand,
  reflect: registerReflectCommand,
  dream: registerDreamCommand,
  search: registerSearchCommand,
  facts: registerFactsCommand,
  agreements: registerAgreementsCommand,
}

type HandlerCache = WeakMap<MemoryCommandDeps, Map<LazyMemoryCommandName, MemoryCommandHandler>>
const handlersByPort = new WeakMap<MemoryCommandPort, HandlerCache>()

export function memoryCommandHandler(
  name: LazyMemoryCommandName,
  pi: MemoryCommandPort,
  deps: MemoryCommandDeps,
): MemoryCommandHandler {
  let byDeps = handlersByPort.get(pi)
  if (byDeps === undefined) {
    byDeps = new WeakMap()
    handlersByPort.set(pi, byDeps)
  }
  let handlers = byDeps.get(deps)
  if (handlers === undefined) {
    handlers = new Map()
    byDeps.set(deps, handlers)
  }
  const known = handlers.get(name)
  if (known !== undefined) return known
  const captured = captureHandler(name, pi, deps)
  handlers.set(name, captured)
  return captured
}

export function runMemoryCommand(
  name: LazyMemoryCommandName,
  pi: MemoryCommandPort,
  deps: MemoryCommandDeps,
  args: string,
  ctx: MemoryCommandContext,
): Promise<string> {
  return memoryCommandHandler(name, pi, deps)(args, ctx)
}

function captureHandler(
  name: LazyMemoryCommandName,
  pi: MemoryCommandPort,
  deps: MemoryCommandDeps,
): MemoryCommandHandler {
  let handler: MemoryCommandHandler | undefined
  REGISTRARS[name](
    {
      registerCommand: (commandName, options) => {
        if (commandName === name && typeof options.handler === "function")
          handler = options.handler as MemoryCommandHandler
      },
      sendUserMessage: (content, options) => pi.sendUserMessage(content, options),
    },
    deps,
  )
  if (handler === undefined) throw new Error(`memory command runtime registered no handler for /${name}`)
  return handler
}
