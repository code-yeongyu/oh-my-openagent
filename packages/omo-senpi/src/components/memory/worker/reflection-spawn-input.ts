import { dirname, join } from "node:path"

import type { OmoConfig } from "@oh-my-opencode/omo-config-core"
import {
  isUnreadableReflectionParkState,
  type MemoryIdentity,
  readReflectionParkFile,
  type ReflectionWorktree,
  type ReservedRun,
} from "@oh-my-opencode/memory-core"

import { prepareReflectionSpawn } from "./spawn"
import { MEMORY_PRESSURE_SOFT_RATIO } from "../status"
import type { ReflectionModelCandidate } from "./resolve-model"
import type { RunAttempt } from "./run-artifacts"

type ReflectionSpawnInput = {
  readonly run: ReservedRun
  readonly worktree: ReflectionWorktree
  readonly mergePolicy: "auto" | "integration"
  readonly category: string
  readonly candidate: ReflectionModelCandidate
  readonly attempt: number
  readonly hardDeadlineAt: number
  readonly memoryRoot?: string
  readonly nextAttempt?: RunAttempt
  readonly config: OmoConfig
  readonly identity: MemoryIdentity
  readonly env: NodeJS.ProcessEnv
  readonly senpiCommand?: string
  readonly senpiPrefixArgs?: readonly string[]
}

/** The last failure's detail when the memory checks refused that run; a success since then has cleared it. */
async function previousRefusal(reflectionDir: string): Promise<string | undefined> {
  try {
    const { lastFailure } = await readReflectionParkFile(reflectionDir)
    return lastFailure?.reason === "completion_validation" ? lastFailure.detail : undefined
  } catch (error) {
    // An unreadable park file never blocks a run; the doctor reports it.
    if (isUnreadableReflectionParkState(error)) return undefined
    throw error
  }
}

export async function prepareReflectionCandidateSpawn(input: ReflectionSpawnInput) {
  const systemTokenBudget = input.config.memory?.compile_warn_tokens ?? 30_000
  const refusal = await previousRefusal(input.identity.paths.reflection)
  return prepareReflectionSpawn({
    run: input.run,
    worktree: input.worktree,
    reflectionSessionsDir: join(input.identity.paths.reflection, "runs"),
    category: input.category,
    model: input.candidate.model,
    thinking: input.candidate.thinking,
    ...(input.candidate.loadExtensions === true ? { loadExtensions: true } : {}),
    attempt: input.attempt,
    hardDeadlineAt: input.hardDeadlineAt,
    memoryRoot: input.memoryRoot ?? dirname(dirname(input.identity.paths.root)),
    maxConcurrentRuns: input.config.memory?.reflection.max_concurrent_runs ?? 1,
    nextAttempt: input.nextAttempt,
    env: input.env,
    mergePolicy: input.mergePolicy,
    skillsUsageSource: join(input.identity.paths.runtime, "skills-usage.json"),
    memoryUsageSource: join(input.identity.paths.runtime, "memory-usage.json"),
    dreamStateSource: join(input.identity.paths.runtime, "dream", "state.json"),
    peoplePolicy: {
      enabled:
        input.config.memory?.agents[input.identity.id]?.people?.enabled ?? input.config.memory?.people.enabled ?? true,
      max_entries:
        input.config.memory?.agents[input.identity.id]?.people?.max_entries ??
        input.config.memory?.people.max_entries ??
        40,
      max_entry_chars:
        input.config.memory?.agents[input.identity.id]?.people?.max_entry_chars ??
        input.config.memory?.people.max_entry_chars ??
        200,
    },
    ...(refusal === undefined ? {} : { previousRefusal: refusal }),
    systemTokenBudget,
    systemTokenTarget: Math.floor(MEMORY_PRESSURE_SOFT_RATIO * systemTokenBudget),
    senpiCommand: input.senpiCommand,
    senpiPrefixArgs: input.senpiPrefixArgs,
  })
}
