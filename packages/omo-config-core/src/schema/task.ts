import { availableParallelism } from "node:os"

import * as z from "zod"

// Task children have no residency cap by default (#8999): a parent may keep every child it
// started. A bound held at the cap refused the next spawn while every resident still ran, and
// limited how many suspended children a resumed parent revived. Residents cost memory in the
// process that hosts them; a user who needs a bound sets a number, and concurrency lanes still
// queue starts - they never refuse one.
const DEFAULT_RESIDENCY_MAX_CHILDREN = "unlimited" as const

const NicknameSetId = z.string().min(1)
const NicknameSetMap = z.record(z.string(), NicknameSetId)
const Nickname = z.string().trim().min(1).max(32).regex(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+$/u)
const TaskNicknamesLayerSchema = z
  .object({
    sets: z.record(NicknameSetId, z.array(Nickname).min(1)).optional(),
    models: NicknameSetMap.optional(),
    agents: NicknameSetMap.optional(),
    categories: NicknameSetMap.optional(),
    default: NicknameSetId.optional(),
    occurrence_style: z.enum(["#", "roman", "full", "arabic"]).optional(),
  })
  .strict()

// References can cross files or harness/profile overlays, so only check them on the merged view.
const TaskNicknamesSchema = TaskNicknamesLayerSchema.superRefine((config, ctx) => {
  const check = (key: string, path: string[]) => {
    if (config.sets !== undefined && Object.hasOwn(config.sets, key)) return
    ctx.addIssue({ code: "custom", path, message: `Unknown task nickname set "${key}"` })
  }
  for (const group of ["models", "agents", "categories"] as const) {
    for (const [key, set] of Object.entries(config[group] ?? {})) check(set, [group, key])
  }
  if (config.default !== undefined) check(config.default, ["default"])
})

// 0 is the numeric spelling of "unlimited" for every cap below: the senpi-task engine maps a 0
// concurrency limit to Infinity and treats a 0 residency cap exactly like the "unlimited" literal.
const ResidencyMaxChildrenInputSchema = z.union([z.number().int().nonnegative(), z.literal("unlimited")])

export const OmoTaskWaitSchema = z
  .object({
    min_ms: z.number().int().positive().default(5000),
    default_ms: z.number().int().positive().default(60000),
    max_ms: z.number().int().positive().default(600000),
  })
  .strict()

export const OmoTaskTeamSettingsSchema = z
  .object({
    max_members: z.number().int().min(1).max(8).default(8),
    max_parallel_members: z.number().int().min(1).max(8).default(4),
    max_wall_clock_minutes: z.number().int().positive().default(120),
  })
  .strict()

export const OmoTaskWarningsSchema = z
  .object({
    unavailable_categories: z.boolean().default(true),
  })
  .strict()

export const IsolationBackendKindSchema = z.enum([
  "auto",
  "apfs",
  "btrfs",
  "zfs",
  "reflink",
  "overlayfs",
  "block-clone",
  "rcopy",
])
export type IsolationBackendKind = z.infer<typeof IsolationBackendKindSchema>

export const OmoTaskIsolationSchema = z
  .object({
    enabled: z.boolean().default(false),
    backend: IsolationBackendKindSchema.default("auto"),
    apply: z.boolean().default(true),
    merge: z.enum(["patch", "branch"]).default("patch"),
    commits: z.enum(["generic", "ai"]).default("generic"),
  })
  .strict()

const isolationDefaults = OmoTaskIsolationSchema.parse({})

export const OmoTaskIsolationLayerSchema = z
  .object({
    enabled: z.boolean().optional(),
    backend: IsolationBackendKindSchema.optional(),
    apply: z.boolean().optional(),
    merge: z.enum(["patch", "branch"]).optional(),
    commits: z.enum(["generic", "ai"]).optional(),
  })
  .strict()

// Bounds for the dag orchestration subsystem. The whole block is optional, but once present every
// key falls back to the engine default in senpi-task's DAG_SETTINGS_DEFAULTS.
export const OmoTaskDagSettingsSchema = z
  .object({
    max_nodes_per_run: z.number().int().positive().default(64),
    max_runs_per_session: z.number().int().positive().default(16),
    subscriber_ring: z.number().int().positive().default(1000),
    heartbeat_ms: z.number().int().positive().default(15000),
    history_default_limit: z.number().int().positive().default(256),
    history_max_limit: z.number().int().positive().default(1000),
    retention_days: z.number().int().positive().default(7),
    max_prompt_bytes: z.number().int().positive().default(262144),
  })
  .strict()

export const OmoTaskSettingsSchema = z
  .object({
    isolation: OmoTaskIsolationSchema.default(isolationDefaults),
    // "auto" defers the choice to the shared task daemon: `process` when this platform can host
    // children as daemon sessions and the ensured daemon advertises the session capabilities, else
    // `in-process`. It is resolved ONCE per parent session, so a child's mode never depends on daemon
    // health at spawn time; an explicit "in-process"/"process" always wins.
    default_execution_mode: z.enum(["auto", "in-process", "process"]).default("auto"),
    // Which runner a `process` child gets: a session of the machine-wide daemon ("host"), or its own
    // OS process ("child-process", and always so on win32). There is no socket key - the host socket
    // is derived from the session; `OMO_RPC_SHARD_ROOT` only moves the directory.
    process_runner: z.enum(["host", "child-process"]).default("host"),
    // How an engine difference on the running daemon is resolved: hand the daemon over to the newer
    // build ("upgrade"), or leave it alone and run children as their own processes ("fallback").
    host_engine_policy: z.enum(["upgrade", "fallback"]).default("upgrade"),
    // Idle lifetime handed to a daemon this client starts; omitted keeps the launch spec's tunable.
    host_idle_exit_ms: z.number().int().positive().optional(),
    // When this session's own task host boots ahead of its first child: "intent" (default) boots it when the
    // model starts streaming the session's first `task` or `task_send` call, so a session that never delegates
    // starts none; "first-turn" boots it on the first prompt, "session-start" also for sessions that never
    // prompt, "off" waits for the first process child. Child sessions and `default_execution_mode: "in-process"`
    // never warm. Under "first-turn", sessions in a Desktop thread host still wait for the delegation intent.
    host_shard_prewarm: z.enum(["off", "intent", "first-turn", "session-start"]).default("intent"),
    default_concurrency: z.number().int().nonnegative().default(5),
    global_concurrency: z.number().int().nonnegative().default(8),
    provider_concurrency: z.record(z.string(), z.number().int().nonnegative()).optional(),
    model_concurrency: z.record(z.string(), z.number().int().nonnegative()).optional(),
    nicknames: TaskNicknamesSchema.optional(),
    max_depth: z.number().int().nonnegative().default(1),
    // omo#10378: the providers a task child may run on (category, subagent, model override and every fallback).
    // Unset keeps today's behavior; set, anything else is refused. Layers only narrow it (loader).
    allowedProviders: z.array(z.string().trim().min(1)).optional(),
    residency_max_children: ResidencyMaxChildrenInputSchema.default(DEFAULT_RESIDENCY_MAX_CHILDREN),
    resident_idle_timeout_ms: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).default(900000),
    ttl_ms: z.number().int().positive().default(86400000),
    state_dir: z.string().optional(),
    reattach_on_reconcile: z.boolean().optional(),
    resume_children: z.boolean().default(true),
    warnings: OmoTaskWarningsSchema.default({ unavailable_categories: true }),
    wait: OmoTaskWaitSchema.default({ min_ms: 5000, default_ms: 60000, max_ms: 600000 }),
    team: OmoTaskTeamSettingsSchema.default({
      max_members: 8,
      max_parallel_members: 4,
      max_wall_clock_minutes: 120,
    }),
    dag: OmoTaskDagSettingsSchema.optional(),
  })
  .strict()

export const OmoTaskDagSettingsLayerSchema = z
  .object({
    max_nodes_per_run: z.number().int().positive().optional(),
    max_runs_per_session: z.number().int().positive().optional(),
    subscriber_ring: z.number().int().positive().optional(),
    heartbeat_ms: z.number().int().positive().optional(),
    history_default_limit: z.number().int().positive().optional(),
    history_max_limit: z.number().int().positive().optional(),
    retention_days: z.number().int().positive().optional(),
    max_prompt_bytes: z.number().int().positive().optional(),
  })
  .strict()

export const OmoTaskWaitLayerSchema = z
  .object({
    min_ms: z.number().int().positive().optional(),
    default_ms: z.number().int().positive().optional(),
    max_ms: z.number().int().positive().optional(),
  })
  .strict()

export const OmoTaskTeamSettingsLayerSchema = z
  .object({
    max_members: z.number().int().min(1).max(8).optional(),
    max_parallel_members: z.number().int().min(1).max(8).optional(),
    max_wall_clock_minutes: z.number().int().positive().optional(),
  })
  .strict()

export const OmoTaskWarningsLayerSchema = z
  .object({
    unavailable_categories: z.boolean().optional(),
  })
  .strict()

export const OmoTaskSettingsLayerSchema = z
  .object({
    isolation: OmoTaskIsolationLayerSchema.optional(),
    default_execution_mode: z.enum(["auto", "in-process", "process"]).optional(),
    process_runner: z.enum(["host", "child-process"]).optional(),
    host_engine_policy: z.enum(["upgrade", "fallback"]).optional(),
    host_idle_exit_ms: z.number().int().positive().optional(),
    host_shard_prewarm: z.enum(["off", "intent", "first-turn", "session-start"]).optional(),
    default_concurrency: z.number().int().nonnegative().optional(),
    global_concurrency: z.number().int().nonnegative().optional(),
    provider_concurrency: z.record(z.string(), z.number().int().nonnegative()).optional(),
    model_concurrency: z.record(z.string(), z.number().int().nonnegative()).optional(),
    nicknames: TaskNicknamesLayerSchema.optional(),
    max_depth: z.number().int().nonnegative().optional(),
    allowedProviders: z.array(z.string().trim().min(1)).optional(),
    residency_max_children: ResidencyMaxChildrenInputSchema.optional(),
    resident_idle_timeout_ms: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
    ttl_ms: z.number().int().positive().optional(),
    state_dir: z.string().optional(),
    reattach_on_reconcile: z.boolean().optional(),
    resume_children: z.boolean().optional(),
    warnings: OmoTaskWarningsLayerSchema.optional(),
    wait: OmoTaskWaitLayerSchema.optional(),
    team: OmoTaskTeamSettingsLayerSchema.optional(),
    dag: OmoTaskDagSettingsLayerSchema.optional(),
  })
  .strict()

export type OmoTaskDagSettings = z.infer<typeof OmoTaskDagSettingsSchema>
export type OmoTaskSettings = z.infer<typeof OmoTaskSettingsSchema>
export type OmoTaskSettingsLayer = z.infer<typeof OmoTaskSettingsLayerSchema>

export function resolveOmoTaskSettings(
  input: unknown,
  resolveParallelism: () => number = availableParallelism,
): OmoTaskSettings {
  const record = z.record(z.string(), z.unknown()).parse(input)
  return OmoTaskSettingsSchema.parse({
    ...record,
    residency_max_children: record["residency_max_children"] ?? DEFAULT_RESIDENCY_MAX_CHILDREN,
    global_concurrency: record["global_concurrency"] ?? Math.max(8, resolveParallelism() * 2),
  })
}
