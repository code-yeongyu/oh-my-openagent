import { chmod, mkdir, readFile, writeFile } from "@oh-my-opencode/memory-core/fs"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"

import {
  loadDreamPersona,
  loadReflectionPersona,
  auditMemoryRepo,
  redactSecretLikeMaterial,
  type ReservedRun,
} from "@oh-my-opencode/memory-core"

import { estimateSystemTokens } from "../commands/tokens"
import type { PrepareReflectionSpawnInput, ReflectionSpawnArgs, ReflectionSpawnPaths } from "./spawn-types"
import { resolveMemoryChildLaunch, withoutForeignPackageDirEnv } from "./senpi-command"
import { OMO_SENPI_DISABLED_ENV } from "../../../extension/disable-env"

export async function prepareReflectionSpawn(input: PrepareReflectionSpawnInput): Promise<ReflectionSpawnArgs> {
  const sessionDir = join(input.reflectionSessionsDir, safeRunId(input.run.runId))
  await mkdir(sessionDir, { recursive: true, mode: 0o700 })
  const transcript = join(sessionDir, "transcript-payload.json")
  const persona = join(sessionDir, "reflection-persona.md")
  const prompt = join(sessionDir, "reflection-task.md")
  const isDream = input.run.request.trigger === "dream"
  if (isDream && (input.systemTokenBudget === undefined || input.systemTokenTarget === undefined)) {
    throw new TypeError("dream spawn requires a system token budget and target")
  }
  // Reflections get the token inputs too (#15054): they are the writer that grows system/.
  const tokenBudget =
    input.systemTokenBudget === undefined || input.systemTokenTarget === undefined
      ? undefined
      : {
          budget: input.systemTokenBudget,
          target: input.systemTokenTarget,
          path: join(sessionDir, "system-tokens.json"),
        }
  const dreamPaths = isDream
    ? {
        skillsUsage: join(sessionDir, "skills-usage.json"),
        memoryUsage: join(sessionDir, "memory-usage.json"),
        dreamState: join(sessionDir, "dream-state.json"),
        dreamPolicy: join(sessionDir, "dream-policy.json"),
        audit: join(sessionDir, "audit.json"),
      }
    : undefined
  const payloadPaths = [
    transcript,
    persona,
    prompt,
    ...(tokenBudget === undefined ? [] : [tokenBudget.path]),
    ...(dreamPaths === undefined ? [] : Object.values(dreamPaths)),
  ]
  // Payload files are chmod 0400 after writing, so a reused run directory (retry with the same
  // runId) must relax the mode before rewriting or the open() fails with EACCES.
  const chmodFile = input.chmodFile ?? chmod
  await Promise.all(
    payloadPaths.map(async (path) => {
      try {
        await chmodFile(path, 0o600)
      } catch (error) {
        if (errorCode(error) !== "ENOENT") throw error
      }
    }),
  )
  await Promise.all([
    writeFile(
      transcript,
      `${JSON.stringify({ schemaVersion: 1, runId: input.run.runId, request: input.run.request }, null, 2)}\n`,
      "utf8",
    ),
    writeFile(persona, isDream ? loadDreamPersona().markdown : loadReflectionPersona().markdown, "utf8"),
    writeFile(prompt, buildTaskPrompt(input.run, input.worktree.dir, transcript), "utf8"),
    ...(tokenBudget === undefined ? [] : [writeSystemTokenEstimate(input.worktree.dir, tokenBudget.path)]),
    ...(dreamPaths === undefined
      ? []
      : [
          copyJsonOrEmpty(input.skillsUsageSource, dreamPaths.skillsUsage),
          copyJsonOrEmpty(input.memoryUsageSource, dreamPaths.memoryUsage),
          copyJsonOrEmpty(input.dreamStateSource, dreamPaths.dreamState),
          writeFile(
            dreamPaths.dreamPolicy,
            `${JSON.stringify({ version: 1, people: input.peoplePolicy }, null, 2)}\n`,
            "utf8",
          ),
          (async () => {
            const systemTokens = await estimateSystemTokens(input.worktree.dir)
            const audit = await auditMemoryRepo(input.worktree.dir, {
              systemTokens,
              budgetTokens: input.systemTokenBudget,
            })
            await writeFile(
              dreamPaths.audit,
              `${JSON.stringify(
                audit,
                (_key, value) => (typeof value === "string" ? redactSecretLikeMaterial(value) : value),
                2,
              )}\n`,
              "utf8",
            )
          })(),
        ]),
  ])
  await Promise.all(payloadPaths.map((path) => chmod(path, 0o400)))

  const dreamTarget =
    isDream && input.run.request.targetDoc !== undefined
      ? resolveDreamTarget(input.worktree.dir, input.run.request.targetDoc)
      : undefined
  const paths: ReflectionSpawnPaths = {
    sessionDir,
    worktree: input.worktree.dir,
    gitCommonDir: dirname(input.worktree.commonConfigPath),
    transcript,
    persona,
    prompt,
    ...(tokenBudget === undefined ? {} : { systemTokens: tokenBudget.path }),
    ...dreamPaths,
    ...(dreamTarget === undefined ? {} : { dreamTarget }),
  }
  const launch = resolveMemoryChildLaunch(input)
  const env: NodeJS.ProcessEnv = {
    ...withoutForeignPackageDirEnv(input.env, launch),
    MEMORY_DIR: input.worktree.dir,
    TRANSCRIPT_PATH: transcript,
    ...(tokenBudget === undefined
      ? {}
      : {
          SYSTEM_TOKENS_PATH: tokenBudget.path,
          SYSTEM_TOKEN_BUDGET: String(tokenBudget.budget),
          SYSTEM_TOKEN_TARGET: String(tokenBudget.target),
        }),
    ...(dreamPaths === undefined
      ? {}
      : {
          SKILLS_USAGE_PATH: dreamPaths.skillsUsage,
          MEMORY_USAGE_PATH: dreamPaths.memoryUsage,
          DREAM_STATE_PATH: dreamPaths.dreamState,
          DREAM_POLICY_PATH: dreamPaths.dreamPolicy,
          AUDIT_PATH: dreamPaths.audit,
          ...(dreamTarget === undefined ? {} : { DREAM_TARGET_PATH: dreamTarget }),
        }),
    SENPI_MEMORY_REFLECTION: "1",
    // Extensions load only for the provider one of them registers; omo's own components would
    // write runtime state into the memory worktree and dirty it (#9175).
    ...(input.loadExtensions === true ? { [OMO_SENPI_DISABLED_ENV]: "1" } : {}),
    // A detached child has no controlling terminal, so senpi's PTY-backed bash session fails with
    // "Native PTY session handle is missing write()" and the child could never git-commit its
    // reflection. pi-pty's documented non-interactive override selects the pipe session backend.
    SENPI_PTY_FORCE_PIPE: "1",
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
    env,
    detached: true,
    paths,
  }
}

// The personas inspect the transcript and memory tree (read/grep/find/ls), edit or create notes and
// skills (edit/write), and commit through git (bash). Inspection through bash alone pays a shell
// round trip per step, which exhausted the run deadline on win32 (#15772).
const REFLECTION_CHILD_TOOLS = "read,grep,find,ls,edit,write,bash"

// Fork mode reuses the parent session's request prefix so the provider cache can hit. That cache
// is keyed on the exact system prompt, tool list, and cwd, so this variant must NOT pass
// --system-prompt/--tools/--no-*/--no-context-files and must run in the PARENT cwd. The reflection
// persona and task prompt ride as the initial message (@file) instead of the system prompt.
export async function prepareReflectionForkSpawn(input: PrepareReflectionSpawnInput): Promise<ReflectionSpawnArgs> {
  const base = await prepareReflectionSpawn(input)
  const parentSessionFile = input.parentSessionFile
  if (parentSessionFile === undefined) {
    throw new Error("fork-mode reflection requires the parent session file")
  }
  // Fork mode replaces the sandboxed argv wholesale, so it must re-apply the launch prefix the
  // base spawn resolved: without it the child is the bare interpreter and dies on senpi flags.
  const args = [
    ...resolveMemoryChildLaunch(input).prefixArgs,
    "-p",
    "--fork",
    parentSessionFile,
    "--no-model-fallback",
    "--session-dir",
    base.paths.sessionDir,
    "--model",
    input.model,
    ...(input.thinking === undefined ? [] : ["--thinking", input.thinking]),
    `@${base.paths.prompt}`,
  ]
  const { [OMO_SENPI_DISABLED_ENV]: _omoDisabled, ...env } = base.env
  return {
    ...base,
    fork: { parentSessionFile },
    args,
    env,
    cwd: input.parentCwd ?? base.cwd,
  }
}

function resolveDreamTarget(worktree: string, targetDoc: string): string {
  if (isAbsolute(targetDoc) || /^[a-zA-Z]:[\\/]/.test(targetDoc) || !targetDoc.endsWith(".md")) {
    throw new TypeError("dream target must be a memory-repo-relative .md document")
  }
  const target = resolve(worktree, targetDoc)
  const confined = relative(resolve(worktree), target)
  if (
    !confined ||
    confined === ".." ||
    confined.startsWith(`..${sep}`) ||
    isAbsolute(confined) ||
    confined.split(sep).includes(".git")
  ) {
    throw new TypeError("dream target escapes the memory worktree")
  }
  return target
}

function buildTaskPrompt(run: ReservedRun, worktree: string, transcript: string): string {
  const focus = run.request.focus ? `\nFocus: ${run.request.focus}` : ""
  const target =
    run.request.targetDoc === undefined
      ? []
      : [`Document maintenance target: ${run.request.targetDoc}`, "Modify no memory document except this target."]
  return [
    "# Reflection mechanics",
    `MEMORY_DIR=${worktree}`,
    `TRANSCRIPT_PATH=${transcript}`,
    "Read the transcript payload, update only files under MEMORY_DIR, and commit every intended memory change.",
    ...target,
    "Do not modify Git administration files. Finish with a clean worktree.",
    `Trigger: ${run.request.trigger}${focus}`,
  ].join("\n")
}

async function writeSystemTokenEstimate(repoDir: string, destination: string): Promise<void> {
  const estimate = await estimateSystemTokens(repoDir)
  await writeFile(
    destination,
    `${JSON.stringify({ totalTokens: estimate.totalTokens, files: estimate.files }, null, 2)}\n`,
    "utf8",
  )
}

async function copyJsonOrEmpty(source: string, destination: string): Promise<void> {
  let content = "{}\n"
  try {
    content = await readFile(source, "utf8")
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error
  }
  await writeFile(destination, content, "utf8")
}

function errorCode(error: unknown): string | undefined {
  if (!(error instanceof Error) || !("code" in error)) return undefined
  return typeof error.code === "string" ? error.code : undefined
}

function safeRunId(runId: string): string {
  const safe = basename(runId.trim())
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
  if (!safe || safe === "." || safe === "..") throw new TypeError("runId must contain a safe identifier")
  return safe.slice(0, 80)
}
