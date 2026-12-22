import type { ToolDefinition } from "@code-yeongyu/senpi"
import type { OmoConfig, OmoTaskSettings } from "@oh-my-opencode/omo-config-core"
import {
  composeHostTaskLifecycle,
  type DestructionPort,
  type LifecycleDeps,
  type TaskLifecycle,
  type TaskRecordStore,
} from "@oh-my-opencode/senpi-task"

import type { SenpiExtensionAPI } from "../../extension/types"
import type { CategoryConfigGenerations } from "./category-config-generation"
import { createInheritedExtensionsResolver, type RunnerBuildContext } from "./engine-runners"
import { createChildParentWiring } from "./child-parent-wiring"
import { createEngineHostRuntime, type EngineHostRuntime } from "./host-execution-mode"
import type { TaskRuntimeContext } from "./runtime-context"

export interface EngineHostWiringInput {
  readonly pi: SenpiExtensionAPI
  // The live user config, the same getter the planner seam reads, so a revival's current generation
  // and a child's exclude_models describe the map new plans resolve against.
  readonly getOmoConfig: () => OmoConfig
  // task.allowedProviders read at each provider request a runner's child sends (omo#10378).
  readonly allowedProviders: () => readonly string[] | undefined
  readonly settings: OmoTaskSettings
  readonly runtime: TaskRuntimeContext
  readonly sharedParentTools: () => readonly ToolDefinition[]
  readonly host?: EngineHostRuntime
  // The raw store: config-generation warnings append to it, and its state dir is the store the
  // shard routing registers in the agent-dir store index.
  readonly baseStore: TaskRecordStore
  readonly generations: CategoryConfigGenerations
  readonly lifecycle: Pick<LifecycleDeps, "store" | "registry" | "kernelToolBindings" | "isolation" | "onStoreMutation">
}

export interface EngineHostWiring {
  readonly host: EngineHostRuntime
  readonly lifecycle: TaskLifecycle
  readonly destruction: DestructionPort
  readonly resolveInheritedExtensions: () => Promise<readonly string[]>
  readonly runnerContext: RunnerBuildContext
}

/**
 * The half of the engine that reaches a task host: the session's host runtime, the lifecycle that
 * revives recorded host sessions through that runtime's endpoint port, and the runner context whose
 * shard routing the `process` runners open children with. The lifecycle and the runners share ONE
 * host runtime, so a revival ensure and a spawn ensure hit the same cache and the same notice list.
 */
export function composeEngineHostWiring(input: EngineHostWiringInput): EngineHostWiring {
  const { pi, getOmoConfig, settings, runtime, baseStore, generations } = input
  const host = input.host ?? createEngineHostRuntime(settings, runtime, pi, { storeDir: baseStore.stateDir })
  const { lifecycle, destruction } = composeHostTaskLifecycle({
    ...input.lifecycle,
    config: settings,
    hostEndpoint: host.hostEndpoint,
    ...(host.agentDir === undefined ? {} : { agentDir: host.agentDir }),
    revivePolicy: {
      currentGeneration: () => {
        const modelRegistry = runtime.modelRegistry()
        return modelRegistry === undefined
          ? generations.current()?.generation
          : generations.observe({ omoConfig: getOmoConfig(), registry: modelRegistry }).generation
      },
      warn: (warning) => {
        baseStore.appendEvent(warning.task_id, { type: "config_generation_mismatch", payload: warning })
        pi.sendMessage(
          {
            customType: "senpi-task.config-generation-mismatch",
            content: "Resuming the recorded task configuration.",
            display: true,
            details: warning,
          },
          {},
        )
      },
    },
  })

  const notifyHostReachable = (socket: string): void => {
    void lifecycle.notifyHostReachable?.(socket)
  }
  const hostRouting = {
    ...host.routing,
    shardEvents: {
      ...host.routing.shardEvents,
      onReattachOutcome: (info: Parameters<NonNullable<typeof host.routing.shardEvents.onReattachOutcome>>[0]) => {
        host.routing.shardEvents.onReattachOutcome?.(info)
        if (info.outcome !== "lost") notifyHostReachable(info.socket)
      },
    },
    storeDir: baseStore.stateDir,
  }
  const parentLink = createChildParentWiring({ pi, runtime, labelOf: (taskId) => childLabel(baseStore, taskId) })
  const baseRunnerContext: RunnerBuildContext = {
    runtime,
    sharedParentTools: input.sharedParentTools,
    settings,
    kernelToolBindings: input.lifecycle.kernelToolBindings,
    agentDir: host.agentDir,
    onHostWarning: host.notices.add,
    onHostReachable: notifyHostReachable,
    hostRouting,
    ...parentLink,
    excludeModels: () => getOmoConfig().exclude_models,
    allowedProviders: input.allowedProviders,
  }
  // One resolver for the whole session, so an ordinary spawn, a revival, a team member and a
  // workpool worker all inherit the SAME package-aware extension list (#8492).
  const resolveInheritedExtensions = createInheritedExtensionsResolver(baseRunnerContext)
  return {
    host,
    lifecycle,
    destruction,
    resolveInheritedExtensions,
    runnerContext: { ...baseRunnerContext, resolveInheritedExtensions },
  }
}

function childLabel(store: TaskRecordStore, taskId: string): string {
  const record = store.load(taskId)
  return record?.name ?? record?.task_summary ?? record?.description ?? taskId
}
