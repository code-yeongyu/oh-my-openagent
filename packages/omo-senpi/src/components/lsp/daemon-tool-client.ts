import { existsSync, realpathSync } from "node:fs"
import { userHomeDir } from "@oh-my-opencode/utils/home-directory"
import { dirname, join, resolve } from "node:path"
import { pathToFileURL } from "node:url"

import { lspInstallDecisionsPath, projectLspConfigPaths, userLspConfigPath } from "./config-paths.js"
import { resolveSenpiPackagedDaemonRuntime } from "./daemon-runtime.js"

interface ToolExecutionResult {
  readonly content: readonly { readonly type: "text"; readonly text: string }[]
  readonly isError?: boolean
  readonly details?: unknown
}

type LspRequestContext = {
  readonly cwd: string
  readonly projectConfigPaths: readonly string[]
  readonly userConfigPath: string
  readonly installDecisionsPath: string
  readonly capabilities: {
    readonly installDecisionTool: boolean
  }
}

const DAEMON_TOOL_NAMES = {
  format: "format",
  lsp_diagnostics: "diagnostics",
  lsp_goto_definition: "goto_definition",
  lsp_find_references: "find_references",
  lsp_symbols: "symbols",
  lsp_prepare_rename: "prepare_rename",
  lsp_rename: "rename",
} as const

type SenpiLspToolName = keyof typeof DAEMON_TOOL_NAMES

class UnsupportedSenpiLspToolError extends Error {
  constructor(readonly toolName: string) {
    super(`Unsupported Senpi LSP daemon tool: ${toolName}`)
    this.name = "UnsupportedSenpiLspToolError"
  }
}

interface DaemonClientModule {
  readonly callToolViaDaemon: (
    name: string,
    args: Record<string, unknown>,
    options?: { readonly context?: LspRequestContext; readonly signal?: AbortSignal },
  ) => Promise<ToolExecutionResult>
}

const cachedClients = new Map<string, Promise<DaemonClientModule>>()

export async function callPackagedDaemonTool(
  name: string,
  args: Record<string, unknown>,
  options: {
    readonly signal?: AbortSignal
    readonly cwd?: string
    readonly homeDir?: string
    readonly env?: Record<string, string | undefined>
  } = {},
  importerUrl = import.meta.url,
): Promise<ToolExecutionResult> {
  const client = await loadPackagedDaemonClient(importerUrl)
  const context = currentSenpiRequestContext(options.cwd, options.homeDir, options.env)
  return client.callToolViaDaemon(toDaemonToolName(name), args, { context, signal: options.signal })
}

export function clearPackagedDaemonToolClientCache(): void {
  cachedClients.clear()
}

function currentSenpiRequestContext(
  cwdInput?: string,
  homeDir?: string,
  env: Record<string, string | undefined> = process.env,
): LspRequestContext {
  const cwd = canonicalCwd(cwdInput)
  const home = resolve(homeDir ?? (env.HOME?.trim() || userHomeDir()))
  return {
    cwd,
    projectConfigPaths: projectLspConfigPaths(cwd),
    userConfigPath: userLspConfigPath(home),
    installDecisionsPath: lspInstallDecisionsPath(home),
    capabilities: { installDecisionTool: false },
  }
}

function canonicalCwd(cwdInput?: string): string {
  const cwd = resolve(cwdInput ?? process.cwd())
  return existsSync(cwd) ? realpathSync(cwd) : cwd
}

function toDaemonToolName(name: string): string {
  if (isSenpiLspToolName(name)) return DAEMON_TOOL_NAMES[name]
  throw new UnsupportedSenpiLspToolError(name)
}

function isSenpiLspToolName(name: string): name is SenpiLspToolName {
  return Object.hasOwn(DAEMON_TOOL_NAMES, name)
}

async function loadPackagedDaemonClient(importerUrl: string): Promise<DaemonClientModule> {
  const runtime = resolveSenpiPackagedDaemonRuntime(importerUrl)
  const clientPath = join(dirname(runtime.cliPath), "client.js")
  let cachedClient = cachedClients.get(clientPath)
  if (!cachedClient) {
    cachedClient = loadPackagedDaemonClientOnce(clientPath)
    cachedClients.set(clientPath, cachedClient)
  }
  return cachedClient
}

async function loadPackagedDaemonClientOnce(clientPath: string): Promise<DaemonClientModule> {
  const loaded: unknown = await import(pathToFileURL(clientPath).href)
  if (!isDaemonClientModule(loaded)) {
    throw new Error(`Packaged LSP daemon runtime is missing public client exports: ${clientPath}`)
  }
  return loaded
}

function isDaemonClientModule(value: unknown): value is DaemonClientModule {
  return isRecord(value) && typeof value["callToolViaDaemon"] === "function"
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
