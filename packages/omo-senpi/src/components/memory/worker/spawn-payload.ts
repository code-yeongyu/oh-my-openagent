import { loadDreamPersona, loadReflectionPersona } from "@oh-my-opencode/memory-core"
import type { PrepareReflectionSpawnInput, ReflectionSpawnArgs } from "./spawn-types"
import { withoutRepositoryCredentials } from "./child-credential-env"
import { withAdoptedEngineTrust } from "./child-engine-trust-env"
import { resolveMemoryChildLaunch, withoutForeignPackageDirEnv } from "./senpi-command"
import { OMO_SENPI_DISABLED_ENV } from "../../../extension/disable-env"

const warning = Symbol.for("omo.memory.missing-spawn-tools")
const processState = globalThis as typeof globalThis & { [warning]?: true }

export async function prepareReflectionSpawn(input: PrepareReflectionSpawnInput): Promise<ReflectionSpawnArgs> {
  const runtime = await import("#omo-memory-commands-runtime").catch(() => undefined)
  const tools =
    typeof runtime?.writeSystemTokenEstimate === "function" &&
    typeof runtime.estimateSystemTokens === "function" &&
    typeof runtime.auditMemoryRepo === "function"
      ? runtime
      : undefined
  if (!tools && !processState[warning]) {
    processState[warning] = true
    console.warn("Memory commands unavailable or outdated. Skipping the token estimate and audit.")
  }
  // The guard and required inputs must still be written if the commands file is missing or old.
  const prepare =
    runtime?.prepareSpawnFiles ?? (await import("#omo-memory-memfs-runtime").catch(() => undefined))?.prepareSpawnFiles
  if (typeof prepare !== "function") {
    throw new Error(
      "Cannot prepare child write confinement. omo's files are from different versions. Restart omo after the update finishes.",
    )
  }
  // Use the persona cached by this bundle at startup, even after an installation changes.
  const personaText = (input.run.request.trigger === "dream" ? loadDreamPersona() : loadReflectionPersona()).markdown
  const { paths, runInputs, tokenBudget, writeConfinement } = await prepare(input, tools, personaText)
  const { transcript, persona, prompt, commitMessage, dreamTarget, sessionDir } = paths
  const launch = resolveMemoryChildLaunch(input)
  const inherited = withoutRepositoryCredentials(withoutForeignPackageDirEnv(input.env, launch))
  if (!tools) {
    delete inherited.SYSTEM_TOKENS_PATH
    delete inherited.AUDIT_PATH
  }
  const env: NodeJS.ProcessEnv = {
    ...inherited,
    MEMORY_DIR: input.worktree.dir,
    TRANSCRIPT_PATH: transcript,
    COMMIT_MESSAGE_PATH: commitMessage,
    ...runInputs,
    ...(dreamTarget === undefined ? {} : { DREAM_TARGET_PATH: dreamTarget }),
    SENPI_MEMORY_REFLECTION: "1",
    // Extensions load only for the provider one of them registers; omo's own components would
    // write runtime state into the memory worktree and dirty it (#9175).
    ...(input.loadExtensions === true ? { [OMO_SENPI_DISABLED_ENV]: "1" } : {}),
  }
  // Verified against senpi packages/coding-agent/src/cli/args.ts and cli/file-processor.ts:
  // -p selects print mode; --system-prompt reads a file path; --tools is a comma allowlist;
  // --no-extensions/--no-skills/--no-prompt-templates/--no-context-files disable discovery, except
  // that a model only an extension-registered provider serves keeps extensions (#9175; the
  // SENPI_MEMORY_REFLECTION sentinel still disables memory inside the child);
  // --session-dir isolates JSONL storage; --model/--thinking select the category result; @file
  // loads the mechanics prompt as the initial non-interactive message. --no-model-fallback pins that
  // model (a named --model alone may still fall back, senpi#8416): the runner walks the category's
  // candidates itself across attempts and records each attempt's model (#13243).
  const args = [
    "-p",
    "--system-prompt",
    persona,
    "--tools",
    REFLECTION_CHILD_TOOLS,
    ...(input.loadExtensions === true ? [] : ["--no-extensions"]),
    // senpi's built-in MCP support stays under --no-extensions and starts every configured server (#18487).
    "--no-mcp",
    // Explicit, so it loads under --no-extensions too: writes stay inside MEMORY_DIR (#17576).
    "--extension",
    writeConfinement,
    "--no-skills",
    "--no-prompt-templates",
    "--no-context-files",
    "--no-model-fallback",
    "--session-dir",
    sessionDir,
    "--model",
    input.model,
    ...(input.thinking === undefined ? [] : ["--thinking", input.thinking]),
    `@${prompt}`,
  ]
  return {
    runId: input.run.runId,
    attempt: input.attempt ?? 1,
    hardDeadlineAt: input.hardDeadlineAt ?? Date.now() + 15 * 60_000,
    memoryRoot: input.memoryRoot,
    maxConcurrentRuns: input.maxConcurrentRuns,
    category: input.category,
    conversationIds: input.run.request.conversationIds,
    model: input.model,
    ...(input.thinking === undefined ? {} : { thinking: input.thinking }),
    ...(input.nextAttempt === undefined ? {} : { nextAttempt: input.nextAttempt }),
    kind: input.run.request.trigger === "dream" ? "dream" : "reflection",
    trigger: input.run.request.trigger,
    ...(input.run.request.trigger === "dream" ? { origin: input.run.request.origin } : {}),
    mergePolicy: input.mergePolicy,
    ...(input.run.request.targetDoc === undefined ? {} : { targetDoc: input.run.request.targetDoc }),
    ...(tokenBudget === undefined
      ? {}
      : { systemTokenBudget: tokenBudget.budget, systemTokenTarget: tokenBudget.target }),
    worktree: input.worktree,
    command: launch.command,
    args: [...launch.prefixArgs, ...args],
    cwd: input.worktree.dir,
    env: withAdoptedEngineTrust(env),
    detached: true,
    paths,
  }
}

// Least privilege (#16172): the personas inspect the transcript and memory tree (read/grep/find/ls) and
// edit, create, restore or delete notes and skills (edit/write, and child-write-confinement.ts's revert_file/delete_file). There is no shell, so the child can run no git, CLI or
// script; the parent commits its edits (child-edits-commit.ts). The child never forks the parent
// session: it gets the transcript as a data file, not as a conversation to continue.
const REFLECTION_CHILD_TOOLS = "read,grep,find,ls,edit,write,revert_file,delete_file"
