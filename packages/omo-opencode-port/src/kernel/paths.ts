import { homedir } from "node:os"
import { join, resolve } from "node:path"
import type { KernelPaths } from "./micro-feature.ts"

function nonEmpty(value: string | undefined): string | undefined {
  return value ? value : undefined
}

export function canonicalAgentDir(env?: NodeJS.ProcessEnv, home?: string): string {
  const effectiveEnv = env ?? process.env
  const explicit = effectiveEnv.OMO_CODING_AGENT_DIR || effectiveEnv.SENPI_CODING_AGENT_DIR || effectiveEnv.PI_CODING_AGENT_DIR
  if (explicit) return explicit
  return join(nonEmpty(effectiveEnv.HOME) ?? nonEmpty(home) ?? homedir(), ".omo", "agent")
}

export type OpencodeRoots = {
  config: string
  data: string
  cache: string
  state: string
}

export function resolveOpencodeRoots(env?: NodeJS.ProcessEnv, home?: string): OpencodeRoots {
  const effectiveEnv = env ?? process.env
  const resolvedHome = nonEmpty(home) ?? nonEmpty(effectiveEnv.HOME) ?? homedir()
  return {
    config: nonEmpty(effectiveEnv.OPENCODE_CONFIG_DIR) ?? join(nonEmpty(effectiveEnv.XDG_CONFIG_HOME) ?? join(resolvedHome, ".config"), "opencode"),
    data: join(nonEmpty(effectiveEnv.XDG_DATA_HOME) ?? join(resolvedHome, ".local/share"), "opencode"),
    cache: join(nonEmpty(effectiveEnv.XDG_CACHE_HOME) ?? join(resolvedHome, ".cache"), "opencode"),
    state: join(nonEmpty(effectiveEnv.XDG_STATE_HOME) ?? join(resolvedHome, ".local/state"), "opencode"),
  }
}

export type ResolvePortDataDirOptions = {
  explicit?: string
  env?: NodeJS.ProcessEnv
  home?: string
  agentDir?: string
}

export function resolvePortDataDir(opts: ResolvePortDataDirOptions = {}): string {
  const explicit = nonEmpty(opts.explicit)
  if (explicit) return explicit
  const env = opts.env ?? process.env
  const trioSet = Boolean(env.OMO_CODING_AGENT_DIR || env.SENPI_CODING_AGENT_DIR || env.PI_CODING_AGENT_DIR)
  if (trioSet) {
    return join(nonEmpty(opts.agentDir) ?? canonicalAgentDir(env, opts.home), "opencode-port")
  }
  return join(resolveOpencodeRoots(env, opts.home).data, "omo-port")
}

export function isDesktopReserved(path: string): boolean {
  // Any segment counts: a path under desktop/ (or desktop.init-*/) is just as
  // reserved as the directory itself, and both separators count (Windows hosts,
  // trailing slashes). "desktop." covers the desktop.init-* family.
  return path.split(/[\\/]+/).some((seg) => seg === "desktop" || seg.startsWith("desktop."))
}

export function assertProjectDirSafe(projectDir: string, home: string = homedir()): string {
  if (isDesktopReserved(projectDir)) {
    throw new Error("refusing desktop-reserved project dir (OmO desktop app data, #9727)")
  }
  if (resolve(projectDir) === resolve(home)) {
    throw new Error("refusing to treat $HOME/.omo as project state (OmO home, #9727)")
  }
  return projectDir
}

export function resolveKernelPaths(input: {
  directory: string
  worktree?: string
  env?: NodeJS.ProcessEnv
  dataDir?: string
}): KernelPaths {
  const env = input.env ?? process.env
  const rawProjectDir = input.worktree ?? input.directory
  // Setup must never crash the host: when the project IS $HOME, its .omo is the
  // OmO home (#9727) — fall back to a synthetic project root instead of throwing.
  // assertProjectDirSafe remains strict for direct callers that want the refusal.
  const home = env.HOME ?? homedir()
  const projectDir =
    rawProjectDir === home || isDesktopReserved(rawProjectDir)
      ? join(home, ".omo-opencode-port")
      : rawProjectDir
  const agentDir = canonicalAgentDir(env)
  const dataDir = resolvePortDataDir({ explicit: input.dataDir, env, home, agentDir })
  for (const [label, dir] of [
    ["agentDir", agentDir],
    ["dataDir", dataDir],
  ] as const) {
    if (isDesktopReserved(dir)) {
      throw new Error(`refusing desktop-reserved ${label} (OmO desktop app data, #9727)`)
    }
  }
  return { agentDir, dataDir, projectDir }
}

export function userMemoryDir(agentID: string): string {
  return join(canonicalAgentDir(), "memory", "agents", agentID)
}

export function computerAuditDir(sessionID: string): string {
  return join(homedir(), ".omo", "computer-audit", sessionID)
}
