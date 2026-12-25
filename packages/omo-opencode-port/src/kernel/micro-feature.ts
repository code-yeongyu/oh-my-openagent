import type { HostClient, V1Hooks } from "./host-types.ts"

export interface MicroFeature<C = Record<string, unknown>> {
  name: string
  apiVersion: 1
  requires?: string[]
  provides?: string[]
  configSchema?: { parse(input: unknown): C }
  claims?: {
    tools?: string[]
    agents?: string[]
    commands?: string[]
    mcps?: string[]
    skills?: string[]
  }
  init(ctx: FeatureContext<C>): Registration | Promise<Registration>
}

export interface FeatureContext<C = Record<string, unknown>> {
  log: (msg: string, meta?: Record<string, unknown>) => void
  location: { directory: string; worktree: string }
  options: Record<string, unknown>
  config: C
  client: HostClient
  storage: StoragePort
  paths: KernelPaths
  injector: PromptGatePort
  services: Map<string, unknown>
  deferStartupWork(fn: () => void | Promise<void>): void
}

export interface Registration {
  hooks?: Array<{ slot: string; order?: number; mode: "open" | "guard"; handler: (...args: never[]) => unknown }>
  tools?: Record<string, unknown>
  agents?: Record<string, unknown>
  commands?: Record<string, unknown>
  mcps?: Record<string, unknown>
  skills?: Record<string, unknown>
  dispose?: () => void | Promise<void>
}

export interface StoragePort {
  get(key: string): Promise<unknown>
  set(key: string, value: unknown): Promise<void>
  delete(key: string): Promise<void>
}

export interface KernelPaths {
  agentDir: string
  dataDir: string
  projectDir: string
}

export interface PromptGatePort {
  inject(input: {
    sessionID: string
    role?: "system" | "user"
    text: string
    marker?: string
    source: string
  }): Promise<{ status: "dispatched" | "skipped-active" | "skipped-duplicate" | "failed"; restored?: boolean; error?: string }>
  isActive(sessionID: string): Promise<boolean>
  /** Host-event driving of the active set (optional: ports without it rely on reserve/hold semantics only). */
  setActive?(sessionID: string, active: boolean): void
}

export function defineFeature<C>(feature: MicroFeature<C>): MicroFeature<C> {
  return feature
}
