import type { RegistryFetch } from "./wait-registry-versions.mjs"

export type TarballFetch =
  | { ok: true; url: string; bytes: Uint8Array; probes: number; waitedMs: number }
  | { ok: false; url: string; reason: string; probes: number; waitedMs: number }

export declare function fetchRegistryTarball(options: {
  readonly spec: string
  /** Probe time included. */
  readonly budgetMs: number
  readonly delayMs: number
  readonly fetchImpl?: RegistryFetch
  readonly now?: () => number
  readonly sleep?: (ms: number) => Promise<void>
}): Promise<TarballFetch>
export declare function tarballFailureLine(
  spec: string,
  failure: { url: string; reason: string; probes: number; waitedMs: number },
): string
