import type { CreateAgentSessionOptions } from "@code-yeongyu/senpi"

import type { ChildHandle as InProcessChildHandle } from "../runners/in-process/child-handle"
import { RunnerError, type ChildSpec } from "../runners/in-process"
import { resolveChildSessionDir } from "../runners/rpc/spawn"
import { type ChildProjectTrust, modelSelector } from "../runners/in-process/runtime-fallback-settings"
import { personaPolicy } from "../runners/rpc/persona-args"
import { dirname } from "node:path"
import type { RpcChildHandle, RpcPersona, RpcRunnerSpec } from "../runners/types"
import { adaptInProcessHandle, adaptRpcHandle, type ManagedChildHandle } from "./child-handle"
import type { ManagedRunner, ManagedStartSpec } from "./types"

// The senpi-typed per-child context the component (todo 17) supplies: it owns agent-dir resolution
// and the parent's auth/model registry, which the string-typed ManagedStartSpec cannot carry.
export type InProcessSessionContext = {
  readonly agentDir?: string
  readonly projectTrusted?: ChildProjectTrust
  readonly authStorage?: CreateAgentSessionOptions["authStorage"]
  readonly modelRegistry?: CreateAgentSessionOptions["modelRegistry"]
  readonly modelRuntime?: ChildSpec["modelRuntime"]
  readonly model?: CreateAgentSessionOptions["model"]
  readonly thinkingLevel?: CreateAgentSessionOptions["thinkingLevel"]
}

export type ResumeSessionContextResult =
  | { readonly ok: true; readonly context: InProcessSessionContext }
  | { readonly ok: false; readonly code: "model_unavailable"; readonly reason: string }

export type InProcessSessionContextProvider = ((spec: ManagedStartSpec) => InProcessSessionContext) & {
  readonly resolveResumeContext?: (spec: ManagedStartSpec) => ResumeSessionContextResult
}

export type InProcessRunnerLike = {
  start(spec: ChildSpec): Promise<InProcessChildHandle>
  startStaged?(
    spec: ChildSpec,
  ): Promise<{ readonly handle: InProcessChildHandle; readonly promptText: string; begin(): void }>
  resume?(spec: ChildSpec, sessionPath: string): Promise<InProcessChildHandle>
}

export type RpcRunnerLike = {
  start(spec: RpcRunnerSpec): Promise<RpcChildHandle>
  settleTeardowns?(): Promise<void>
}

/**
 * What the parent session may do with instruction files. "skip": started without them, though its rules builtin still
 * runs. "denied": its grants withhold them, so the child's rules and nested AGENTS.md builtins stay off, too.
 */
export type ContextFileAccess = "read" | "skip" | "denied"

function childContextFiles(
  access: ContextFileAccess,
  origin: ManagedStartSpec["contextOrigin"],
): Pick<ChildSpec, "contextFiles"> {
  if (access === "skip") return {}
  if (access === "denied") return { contextFiles: "denied" }
  return { contextFiles: origin === undefined ? {} : { origin } }
}

export function createInProcessManagedRunner(
  runner: InProcessRunnerLike,
  context: InProcessSessionContextProvider = () => ({}),
  contextFileAccess: () => ContextFileAccess = () => "read",
): ManagedRunner {
  const startStaged = runner.startStaged?.bind(runner)
  const toChildSpec = (spec: ManagedStartSpec, session: InProcessSessionContext): ChildSpec => ({
    ...toBaseChildSpec(spec, session),
    ...childContextFiles(contextFileAccess(), spec.contextOrigin),
  })
  return {
    async start(spec: ManagedStartSpec): Promise<ManagedChildHandle> {
      const childSpec = toChildSpec(spec, context(spec))
      return adaptInProcessHandle(await runner.start(childSpec))
    },
    ...(startStaged === undefined
      ? {}
      : {
          async startStaged(spec: ManagedStartSpec) {
            const staged = await startStaged(toChildSpec(spec, context(spec)))
            const child = adaptInProcessHandle(staged.handle)
            return {
              child,
              firstPrompt: staged.promptText,
              begin: () => {
                staged.begin()
                return { turnId: "initial", outcome: child.waitForOutcome() }
              },
            }
          },
        }),
    async resume(spec: ManagedStartSpec, sessionPath: string): Promise<ManagedChildHandle> {
      const resolved = context.resolveResumeContext?.(spec)
      if (resolved !== undefined && !resolved.ok) {
        throw new RunnerError({ kind: resolved.code, message: resolved.reason })
      }
      if (runner.resume === undefined) {
        throw new RunnerError({ kind: "session_unavailable", message: "in-process runner cannot resume sessions" })
      }
      const childSpec = toChildSpec(spec, resolved?.context ?? context(spec))
      return adaptInProcessHandle(await runner.resume(childSpec, sessionPath))
    },
  }
}

export function createRpcManagedRunner(runner: RpcRunnerLike): ManagedRunner {
  return {
    settleTeardowns: () => runner.settleTeardowns?.() ?? Promise.resolve(),
    async start(spec: ManagedStartSpec): Promise<ManagedChildHandle> {
      const rpcSpec: RpcRunnerSpec = {
        ...(spec.probeProviderRequest === true ? { probeProviderRequest: true } : {}),
        task_id: spec.taskId,
        cwd: spec.cwd,
        state_dir: spec.stateDir,
        taskStoreDir: dirname(dirname(spec.stateDir)),
        prompt: spec.prompt,
        // A detached rpc child cannot share the parent's in-memory model registry; thread the resolved
        // provider/modelId so the child resolves the requested model on its own command line.
        ...(spec.model !== undefined ? { model: spec.model } : {}),
        ...(spec.reasoning !== undefined ? { reasoning: spec.reasoning } : {}),
        ...(spec.variant !== undefined ? { variant: spec.variant } : {}),
        ...(spec.fallbackModels !== undefined ? { fallbackModels: spec.fallbackModels.map(modelSelector) } : {}),
        ...(spec.extensions !== undefined ? { extensions: spec.extensions } : {}),
        ...(spec.memberEnv !== undefined ? { memberEnv: spec.memberEnv } : {}),
        depth: spec.depth,
        parent_session_id: spec.parentSessionId,
        root_session_id: spec.rootSessionId,
        ...(spec.traceparent !== undefined ? { traceparent: spec.traceparent } : {}),
        ...rpcPersona(spec),
      }
      return adaptRpcHandle(await runner.start(rpcSpec))
    },
  }
}

/**
 * The persona fields of a managed spec, for every out-of-process launch path (start and respawn). Instructions
 * no carrier on this platform can hold refuse the launch here (`PersonaTooLargeError`), before any runner I/O.
 */
export function rpcPersona(spec: Pick<ManagedStartSpec, keyof RpcPersona>): RpcPersona {
  const persona = {
    ...(spec.instructions !== undefined ? { instructions: spec.instructions } : {}),
    ...(spec.toolAllowlist !== undefined ? { toolAllowlist: spec.toolAllowlist } : {}),
    ...(spec.toolDenylist !== undefined ? { toolDenylist: spec.toolDenylist } : {}),
    ...(spec.memberScopedToolNames !== undefined ? { memberScopedToolNames: spec.memberScopedToolNames } : {}),
  }
  personaPolicy(persona, process.platform)
  return persona
}

function toBaseChildSpec(spec: ManagedStartSpec, context: InProcessSessionContext): ChildSpec {
  return {
    ...(spec.onProviderRequest === undefined ? {} : { onProviderRequest: spec.onProviderRequest }),
    taskId: spec.taskId,
    cwd: spec.cwd,
    // ManagedStartSpec.stateDir is already join(stateDir, "children", taskId); the session dir
    // nests sessions/<taskId>/ under it, identical to the rpc child's layout (spawn.ts).
    sessionDir: resolveChildSessionDir(spec.stateDir, spec.taskId),
    depth: spec.depth,
    parentSessionId: spec.parentSessionId,
    rootSessionId: spec.rootSessionId,
    prompt: spec.prompt,
    ...(context.agentDir !== undefined ? { agentDir: context.agentDir } : {}),
    ...(context.projectTrusted !== undefined ? { projectTrusted: context.projectTrusted } : {}),
    ...(context.authStorage !== undefined ? { authStorage: context.authStorage } : {}),
    ...(context.modelRegistry !== undefined ? { modelRegistry: context.modelRegistry } : {}),
    ...(context.modelRuntime !== undefined ? { modelRuntime: context.modelRuntime } : {}),
    ...(context.model !== undefined ? { model: context.model } : {}),
    ...(context.thinkingLevel !== undefined ? { thinkingLevel: context.thinkingLevel } : {}),
    ...(spec.model !== undefined ? { selectedModel: spec.model } : {}),
    ...(spec.requestedModel !== undefined ? { requestedModel: spec.requestedModel } : {}),
    ...(spec.fallbackModels !== undefined ? { fallbackModels: spec.fallbackModels } : {}),
    ...(spec.resolvedModel !== undefined ? { resolvedModel: spec.resolvedModel } : {}),
    ...(spec.agentType !== undefined ? { agentType: spec.agentType } : {}),
    ...(spec.instructions !== undefined ? { instructions: spec.instructions } : {}),
    ...(spec.toolAllowlist !== undefined ? { toolAllowlist: spec.toolAllowlist } : {}),
    ...(spec.toolDenylist !== undefined ? { toolDenylist: spec.toolDenylist } : {}),
    ...(spec.includeTaskTools !== undefined ? { includeTaskTools: spec.includeTaskTools } : {}),
    ...(spec.memberScopedToolNames !== undefined ? { memberScopedToolNames: spec.memberScopedToolNames } : {}),
    ...(spec.memberScopedTools !== undefined ? { memberScopedTools: spec.memberScopedTools } : {}),
    ...(spec.kernelTools !== undefined ? { kernelTools: spec.kernelTools } : {}),
  }
}
