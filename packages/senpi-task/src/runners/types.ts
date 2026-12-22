import type { AgentSessionEvent, SessionEntry } from "@code-yeongyu/senpi"
import type { ChildScopedModel } from "../child-model-scope"
import type { RunnerOutcome } from "./in-process/child-handle"
import type { ChildExtensionListener } from "./child-extension-events"
import type { EffectiveModel } from "./pinned-model-equivalence"
import type { TaskRecord } from "../state"
import type { HostTurnReconciliation } from "./rpc-host/reconcile-turn"
import type { NativeRunPause } from "../pause/native-child-pause"
import type { PendingWorkEvidence } from "./pending-async-work"

export type RpcSwitchSessionResult = { readonly cancelled: boolean }

export type RpcEntriesResult = {
  readonly entries: readonly SessionEntry[]
  readonly leafId: string | null
}

export type RpcSpawnSpec = {
  readonly cwd: string
  readonly extensions?: readonly string[]
  readonly memberEnv?: Readonly<Record<string, string>>
}

// The agent persona an out-of-process child must get, as an in-process child gets it through its
// session options: as senpi flags for its own process (rpc/persona-args.ts), or as
// `open_session.persona` for a daemon-hosted session (rpc-host/session-transport.ts).
export type RpcPersona = {
  readonly instructions?: string
  readonly toolAllowlist?: readonly string[]
  readonly toolDenylist?: readonly string[]
  readonly memberScopedToolNames?: readonly string[]
}

export type RpcRunnerSpec = RpcPersona & {
  readonly probeProviderRequest?: boolean
  readonly onHostSessionAccepted?: () => void
  readonly taskStoreDir?: string
  readonly task_id: string
  readonly cwd: string
  readonly state_dir: string
  readonly prompt: string
  readonly resumeSessionPath?: string
  // The endpoint a daemon-hosted child's record names. A revival opens there and nowhere else; the
  // per-child process runner ignores it.
  readonly hostSocket?: string
  // The tree and shard key a daemon-hosted child carries in its session context (`tree_key` /
  // `shard_key`), so ITS children reuse the same host. Stamped by `RpcHostRunner`, never by callers.
  readonly treeKey?: string
  readonly shardKey?: string
  // The provider/modelId the child must resolve. A separate OS process cannot share the parent's
  // in-memory registry, so the model is threaded onto the child command line (`--model`).
  readonly model?: string
  // The resolved reasoning the child must apply as its thinking level (`--thinking`).
  readonly reasoning?: string
  // The resolved variant the child must apply as its thinking level (`--thinking`).
  readonly variant?: string
  // The child's own fallback chain after `model`, as `provider/model[:thinking]` selectors in try order.
  // A daemon-hosted child sends it as `open_session.retryFallback` (#9512) and a per-child process as
  // `set_retry_fallback` (#9582); a child whose engine cannot hold it is never started (#12006).
  readonly fallbackModels?: readonly string[]
  // Extension entry paths the child must load (`-e`). The child is spawned with `--no-extensions` and
  // then ONLY these are loaded, so a keyless local provider (or a production `-e` extension) the parent
  // registered is reproducible in the detached child without inheriting the parent's whole package set.
  readonly extensions?: readonly string[]
  readonly memberEnv?: Readonly<Record<string, string>>
  // The child's own place in the task tree. A process child boots its own task engine, which reads
  // these back (per-child env or daemon session context) so ITS spawns count from here, not from 0.
  readonly depth?: number
  readonly parent_session_id?: string
  readonly root_session_id?: string
  // omo.json task.allowedProviders is set (omo#10378): the child's provider gate keys on its spawn ancestry, so a
  // launch whose engine would drop it (or that has no parent to record) is refused instead of started.
  readonly requireAncestry?: true
  // The model scope the child must hold under task.allowedProviders (never empty; see childModelScope). Applied with
  // `set_scoped_models` before the first prompt, so the child's selectors and completion() tiers stay on the list.
  readonly scopedModels?: readonly ChildScopedModel[]
  // The delegating turn's W3C traceparent, read back the same two ways (per-child env or daemon session
  // context) so the child's turn spans continue the parent's trace.
  readonly traceparent?: string
  // The parent's approval mode a separate-process child launches with (`--permission-preset`, #6189 F2c).
  readonly permissionPreset?: string
}

export type ChildEventListener = (event: AgentSessionEvent) => void

/** The durable id an input is sent under: the child holds it under this id (#2838 step 4). */
export type InputIdentity = { readonly clientMessageId: string }

export type ChildHandle = {
  reconcileInputs?(): Promise<void>
  readonly task_id: string
  readonly runPause?: NativeRunPause
  readonly sessionId: string | undefined
  readonly pid: number | undefined
  /** The model the child actually opened on, when its open path observed one (host get_state; #9722). */
  readonly reportedModel?: EffectiveModel
  steer(text: string, identity?: InputIdentity): Promise<void>
  followUp(text: string, identity?: InputIdentity): Promise<void>
  abort(): Promise<void>
  subscribe(listener: ChildEventListener): () => void
  subscribeExtensionEvents?(listener: ChildExtensionListener): () => void
  waitForIdle(): Promise<void>
  waitForOutcome?(): Promise<RunnerOutcome>
  hasExited?(): boolean
  lastAssistantText(): string | undefined
  dispose(): Promise<void>
}

export type ChildExitFacts = {
  readonly pid: number | undefined
  readonly code: number | null
  readonly signal: NodeJS.Signals | null
  readonly stderrTail: string
}

export type ChildExitOutcome =
  | { readonly kind: "clean"; readonly facts: ChildExitFacts }
  | { readonly kind: "killed"; readonly facts: ChildExitFacts }
  | { readonly kind: "crashed"; readonly facts: ChildExitFacts }
  | { readonly kind: "spawn_error"; readonly message: string; readonly facts: ChildExitFacts }

export type RunnerErrorFacts = {
  readonly status: "error"
  readonly killed: boolean
  readonly error_message: string
  readonly exit: ChildExitFacts
}

export type TerminateOptions = {
  readonly sigkillDelayMs?: number
  /** A parked child hands its session to another process. Give it a chance to finish its last write. */
  readonly park?: boolean
}

export type RpcTerminalAssistantMessage = {
  readonly text?: string
  readonly stopReason?: string
  readonly errorMessage?: string
}

export type RpcChildHandle = ChildHandle & {
  reconcileTurn?(record: Pick<TaskRecord, "host_session" | "final_response">): Promise<HostTurnReconciliation>
  readonly spawnSpec?: RpcSpawnSpec
  terminalAssistantMessage?(): RpcTerminalAssistantMessage | undefined
  wasAbortedByUser?(): boolean
  // Whether the session this handle re-joined is idle (no stream, compaction, or queued work).
  // `undefined` = unreadable, which must never be read as idle (senpi#3266).
  sessionIdle?(): Promise<boolean | undefined>
  // Fires when the child starts a run on its own after its turn settled (omo#9069).
  onSelfResumed?(listener: () => void): () => void
  // A revival found the turn already finished in the transcript: settle it with that answer (omo#9069).
  // `evidence`: what the transcript records about the child's own async work after that answer; work
  // still pending makes it an interim note held on that work, never the result (omo#10487).
  adoptFinishedTurn?(finalResponse: string, evidence: PendingWorkEvidence): Promise<void>
  switchSession?(sessionPath: string): Promise<RpcSwitchSessionResult>
  getEntries?(since?: string): Promise<RpcEntriesResult>
  terminate(options?: TerminateOptions): Promise<void>
  exitOutcome(): ChildExitOutcome | undefined
  waitForExit(): Promise<ChildExitOutcome>
  lastSeen(): number | undefined
}
