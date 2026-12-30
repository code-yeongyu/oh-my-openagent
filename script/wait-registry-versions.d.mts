export type RegistryFetch = (
  url: string,
  init?: { headers?: Record<string, string>; cache?: string; signal?: AbortSignal },
) => Promise<Response>
export type PendingSpec = { spec: string; reason: string }
/** A package that ran out of its own budget: how many probes it got and how long it waited. */
export type UnservedSpec = PendingSpec & { probes: number; waitedMs: number }

export declare function parseSpec(spec: string): { name: string; version: string }
export declare function pendingSpecs(specs: readonly string[], fetchImpl?: RegistryFetch): Promise<PendingSpec[]>
export declare function waitForRegistryVersions(options: {
  readonly specs: readonly string[]
  /** Each package's own budget, probe time included; packages wait concurrently. */
  readonly budgetMs: number
  readonly delayMs: number
  readonly fetchImpl?: RegistryFetch
  readonly now?: () => number
  readonly sleep?: (ms: number) => Promise<void>
  readonly log?: (line: string) => void
}): Promise<{ ok: boolean; pending: UnservedSpec[] }>
export declare function registryWaitFailureLines(pending: readonly UnservedSpec[], budgetMs: number): string[]
export declare function platformPackageNames(rootManifest: { optionalDependencies?: Record<string, string> }): string[]
