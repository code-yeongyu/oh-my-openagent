import type { HostClient } from "./host-types.ts"
import type { FeatureContext, MicroFeature, StoragePort } from "./micro-feature.ts"
import { resolveKernelPaths } from "./paths.ts"
import { PromptGate } from "./prompt-gate.ts"

export interface ComposerDeps {
  client: HostClient
  directory: string
  worktree?: string
  options?: Record<string, unknown>
  durableConfig?: Record<string, unknown>
  disabledFeatures?: Set<string>
  env?: NodeJS.ProcessEnv
  dataDir?: string
  logger?: (msg: string, meta?: Record<string, unknown>) => void
  promptGate?: PromptGate
  services?: Map<string, unknown>
}

export class FileStoragePort implements StoragePort {
  private readonly map = new Map<string, unknown>()
  async get(key: string): Promise<unknown> { return this.map.get(key) }
  async set(key: string, value: unknown): Promise<void> { this.map.set(key, value) }
  async delete(key: string): Promise<void> { this.map.delete(key) }
}

export interface ComposedContext {
  forFeature<C>(feature: MicroFeature<C>): FeatureContext<C>
  /** Drains callbacks queued via deferStartupWork, in order; failures are logged, never thrown. */
  runDeferred(): Promise<void>
}

export function createFeatureContext(deps: ComposerDeps): ComposedContext {
  const gate = deps.promptGate ?? new PromptGate(deps.client)
  const storage = new FileStoragePort()
  const services = deps.services ?? new Map<string, unknown>()
  const deferred: Array<() => void | Promise<void>> = []
  const paths = resolveKernelPaths({
    directory: deps.directory,
    worktree: deps.worktree,
    env: deps.env,
    dataDir: deps.dataDir,
  })
  const log = deps.logger ?? ((msg: string, meta?: Record<string, unknown>) => {
    void msg; void meta
  })
  return {
    async runDeferred() {
      // Loop (not a snapshot) so work deferred by deferred work also runs.
      while (deferred.length > 0) {
        const fn = deferred.shift()!
        try {
          await fn()
        } catch (err) {
          log("[omo-port] deferred startup work failed", { error: err instanceof Error ? err.message : String(err) })
        }
      }
    },
    forFeature(feature) {
      let config: unknown = {}
      const schema = feature.configSchema
      const durable = (deps.durableConfig ?? {}) as Record<string, unknown>
      const top = durable[feature.name]
      const block = isConfigRecord(durable["opencode"]) ? durable["opencode"] : isConfigRecord(durable["[opencode]"]) ? durable["[opencode]"] : undefined
      const fromBlock = block?.[feature.name]
      const topIsEmptyRecord = isConfigRecord(top) && Object.keys(top).length === 0
      const raw = (top === undefined || topIsEmptyRecord) && fromBlock !== undefined ? fromBlock : (top ?? fromBlock ?? {})
      try {
        config = schema ? schema.parse(raw) : raw
      } catch {
        config = raw
        log(`[omo-port] config schema failed for ${feature.name}; using raw`, { feature: feature.name })
      }
      return {
        log,
        location: { directory: deps.directory, worktree: deps.worktree ?? deps.directory },
        options: deps.options ?? {},
        config: config as never,
        client: deps.client,
        storage,
        paths,
        injector: gate,
        services,
        deferStartupWork(fn) { deferred.push(fn) },
      } as FeatureContext<never>
    },
  }
}

export function gateOf(g: PromptGate): PromptGate { return g }

function isConfigRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
