import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs"
import { relative } from "node:path"

export function diagTree(root: string): string[] {
  const out: string[] = []
  const walk = (dir: string) => {
    let entries: import("node:fs").Dirent[] = []
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch (error) {
      out.push(`${relative(root, dir)} READDIR-ERROR ${String(error)}`)
      return
    }
    for (const entry of entries) {
      const path = join(dir, entry.name)
      let mtime = "?"
      try {
        mtime = statSync(path).mtimeMs.toFixed(0)
      } catch (error) {
        mtime = `STAT-ERROR ${String(error)}`
      }
      out.push(`${relative(root, path)}${entry.isDirectory() ? "/" : ""} ${mtime}`)
      if (entry.isDirectory()) walk(path)
    }
  }
  walk(root)
  return out.slice(0, 200)
}
import { tmpdir } from "node:os"
import { join } from "node:path"

import type { ToolDefinition } from "@code-yeongyu/senpi"
import { Type } from "typebox"

import { loadSenpiBarrel } from "../../lazy/senpi-barrel"
import { InProcessRunner } from "../../runners/in-process"
import { createInProcessManagedRunner } from "../runner"
import type { ManagedRunner } from "../types"
import type { ManagedChildHandle } from "../child-handle"
import { answer, ALT, CLAUDE, MODELS, type ProviderCall, type Step, testModel } from "./model-chain-answers"
import { type EngineRunner, type EngineRunnerKind, engineAgentDir, startEngineRunner } from "./model-chain-engines"

export { ALT, CLAUDE, type ProviderCall, type Step }
export const COUNT_TOOL = "count_once"

export type RunnerKind = "in-process" | EngineRunnerKind

export type ModelChainWorld = {
  readonly settingsPath: string
  readonly calls: readonly ProviderCall[]
  toolRuns(): number
  /** How many times a child started by `runner()` was aborted before `dispose()`. */
  aborts(): number
  runner(): ManagedRunner
  engineRunner(
    kind: EngineRunnerKind,
    options?: { readonly hiddenCapabilities?: readonly string[] },
  ): Promise<ManagedRunner>
  /** The settings file an engine runner reads, copied byte for byte from `settingsPath` when it starts. */
  engineSettingsPath(kind: EngineRunnerKind): string
  dispose(): Promise<void>
}

export type ModelChainWorldOptions = {
  readonly userFallbackChains?: Readonly<Record<string, readonly string[]>>
}

/**
 * Three logged-in providers behind a real senpi engine. Each model answers from its own script (then
 * completes), every request records how many tool results its context carried, and one tool counts
 * how often it actually ran, so a test can tell a resumed transcript from a re-run. The same providers
 * load into a per-child process or a socket host through `engineRunner`.
 */
export async function createModelChainWorld(
  scripts: Readonly<Record<string, readonly Step[]>>,
  options: ModelChainWorldOptions = {},
): Promise<ModelChainWorld> {
  const { ModelRegistry, ModelRuntime } = await loadSenpiBarrel()
  const root = mkdtempSync(join(tmpdir(), "senpi-task-model-chain-"))
  const agentDir = join(root, "agent")
  mkdirSync(agentDir, { recursive: true })
  const settingsPath = join(agentDir, "settings.json")
  const retry =
    options.userFallbackChains === undefined ? {} : { retry: { fallbackChains: options.userFallbackChains } }
  writeFileSync(
    settingsPath,
    `${JSON.stringify({ defaultProvider: CLAUDE, defaultModel: "primary", ...retry }, null, 2)}\n`,
  )
  const engines: EngineRunner[] = []
  const modelRuntime = ModelRuntime.createSync({ agentDir })
  const modelRegistry = new ModelRegistry(modelRuntime)
  const remaining = new Map(Object.entries(scripts).map(([model, steps]) => [model, [...steps]]))
  const calls: ProviderCall[] = []
  const handles = new Set<ManagedChildHandle>()
  let toolRuns = 0
  let aborts = 0

  for (const [provider, ids] of Object.entries(MODELS)) {
    Reflect.apply(modelRegistry.registerProvider, modelRegistry, [
      provider,
      {
        api: "openai-completions",
        baseUrl: `file://${provider}`,
        apiKey: "test-key",
        models: ids.map(testModel),
        async streamSimple(
          model: { readonly id: string },
          context: { readonly messages: readonly { readonly role: string }[] },
          options: { readonly onPayload?: (payload: unknown) => unknown },
        ) {
          // Real providers call this hook immediately before sending their request. The synthetic
          // provider has no HTTP payload, but must preserve that boundary for request-time budgets.
          await options.onPayload?.({ model: model.id })
          const key = `${provider}/${model.id}`
          calls.push({
            model: key,
            toolResults: context.messages.filter((message) => message.role === "toolResult").length,
          })
          const step = remaining.get(key)?.shift() ?? "complete"
          return answer(provider, model.id, step)
        },
      },
    ])
  }

  const countTool: ToolDefinition = {
    name: COUNT_TOOL,
    label: COUNT_TOOL,
    description: "Counts how often it ran.",
    parameters: Type.Object({}),
    execute: async () => {
      toolRuns += 1
      return { content: [{ type: "text", text: `ran ${toolRuns}` }], details: undefined }
    },
  }

  return {
    settingsPath,
    get calls(): readonly ProviderCall[] {
      return [...calls, ...engines.flatMap((engine) => engine.calls)]
    },
    toolRuns: () => toolRuns,
    aborts: () => aborts,
    // The parent's UI allows the child's gated call: from senpi 2026.11.6-3 a delegated child whose parent session is not
    // live asks before running the shared tool (it would be refused with no UI), so the count tool would never run.
    runner: () => {
      const runner = createInProcessManagedRunner(
        new InProcessRunner({
          sharedParentTools: [countTool],
          dialogs: { forward: async () => ({ kind: "value", value: "Allow once" }) },
        }),
        (spec) => {
          const [provider, id] = (spec.model ?? "").split("/")
          const model = provider === undefined || id === undefined ? undefined : modelRegistry.find(provider, id)
          return {
            agentDir,
            projectTrusted: false,
            modelRegistry,
            modelRuntime,
            ...(model === undefined ? {} : { model }),
          }
        },
      )
      return {
        ...runner,
        start: async (spec) => {
          const started = await runner.start(spec)
          const handle: ManagedChildHandle = {
            ...started,
            abort: async () => {
              aborts += 1
              await started.abort()
            },
          }
          handles.add(handle)
          return handle
        },
      }
    },
    engineRunner: async (kind, engineOptions = {}) => {
      const engine = await startEngineRunner(kind, { root, settingsPath, scripts, ...engineOptions })
      engines.push(engine)
      return engine.runner
    },
    engineSettingsPath: (kind) => join(engineAgentDir(root, kind), "settings.json"),
    dispose: async () => {
      const stamps: string[] = []
      const stamp = (label: string) => stamps.push(`${Date.now()} ${label}`)
      try {
        stamp("handles-start")
        await Promise.all(
          [...handles].map(async (handle) => {
            await handle.abort()
            await handle.dispose()
          }),
        )
        stamp("engines-start")
        for (const engine of engines.splice(0)) await engine.stop()
        stamp("engines-end")
      } finally {
        let rmError = "none"
        try {
          rmSync(root, { recursive: true, force: true })
        } catch (error) {
          rmError = String(error)
        }
        stamp(`rm-end exists=${existsSync(root)} error=${rmError}`)
        const leftAtRm = existsSync(root) ? diagTree(root) : []
        const registry: unknown[] = Reflect.get(globalThis, Symbol.for("diag16736")) ?? []
        registry.push({ root, stamps, leftAtRm })
        Reflect.set(globalThis, Symbol.for("diag16736"), registry)
      }
    },
  }
}
