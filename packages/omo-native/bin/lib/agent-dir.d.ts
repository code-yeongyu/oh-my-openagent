type Env = Readonly<Record<string, string | undefined>>

export type AdoptionResult = { adopted: boolean; copied: string[]; backfilled: string[] }

export const AGENT_DIR_ENV_NAMES: string[]
export const ADOPTION_MARKER: string
export const ADOPTED_STATE_FILES: string[]
export function userHomeDir(env?: Env, platform?: NodeJS.Platform): string
export function runtimeHome(env?: Env): string
export function canonicalAgentDir(env?: Env, home?: string): string
export function defaultAgentDir(home: string): string
export function legacyFlatAgentDir(home: string): string
export function ensureAgentDir(agentDir: string): void
export function adoptLegacyFlatState(env?: Env, home?: string): AdoptionResult
