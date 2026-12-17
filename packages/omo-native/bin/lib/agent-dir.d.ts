type Env = Readonly<Record<string, string | undefined>>

export type AdoptionResult = { adopted: boolean; copied: string[]; backfilled: string[] }

export const AGENT_DIR_ENV_NAMES: string[]
export const ADOPTION_MARKER: string
export const TEST_AGENT_DIR_GUARD_ENV: string
export const TEST_USE_REAL_AGENT_DIR_ENV: string
export class RealAgentDirInTestError extends Error {
  readonly agentDir: string
  constructor(agentDir: string)
}
export const ADOPTED_STATE_FILES: string[]
export function userHomeDir(env?: Env, platform?: NodeJS.Platform): string
export const OMO_HOME_ENV: string
export function omoHomeDir(
  env?: Env,
  home?: string,
  paths?: { join(...parts: string[]): string; resolve(...parts: string[]): string },
): string
export const OMO_HOME_FLAG: string
export class OmoHomeFlagError extends Error {}
export function applyOmoHomeFlag(argv?: string[], env?: Record<string, string | undefined>): void
export function runtimeHome(env?: Env): string
export function canonicalAgentDir(env?: Env, home?: string): string
export function defaultAgentDir(home: string, env?: Env): string
export function legacyFlatAgentDir(home: string, env?: Env): string
export function ensureAgentDir(agentDir: string): void
export function adoptLegacyFlatState(env?: Env, home?: string): AdoptionResult
