import { existsSync, statSync } from "node:fs"
import { dirname, isAbsolute } from "node:path"
import { fileURLToPath } from "node:url"

import type { ComponentContext, OmoSenpiComponent, SenpiExtensionAPI } from "../../extension/types"

export interface AstGrepComponentOptions {
  readonly env?: Record<string, string | undefined>
  readonly nodeExecutable?: string
  readonly resolveCwd?: () => string
  readonly resolveEntry?: () => string
}

const AST_GREP_COMPONENT_NAME = "ast-grep"
const AST_GREP_MCP_SERVER_NAME = "_ast_grep"
const PROJECT_CWD_ENV = "OMO_AST_GREP_PROJECT_CWD"
// Lets a bun-compiled host binary (process.execPath) execute the staged script;
// inert for node and for the bun interpreter itself.
const BUN_BE_BUN_ENV = "BUN_BE_BUN"
// senpi starts an MCP server with HOME, PATH and a few more names. These decide whether and how the server may download
// sg.
const FORWARDED_ENV = [
  "OMO_OFFLINE",
  "SENPI_OFFLINE",
  "PI_OFFLINE",
  "HTTPS_PROXY",
  "https_proxy",
  "NO_PROXY",
  "no_proxy",
  "NODE_EXTRA_CA_CERTS",
] as const
// These decide which program runs. A relative path would name a file of whatever project is open, so only an absolute one
// is passed on.
const FORWARDED_LOCATIONS = ["OMO_HOME", "OMO_AST_GREP_SG_PATH"] as const

export function createAstGrepComponent(options: AstGrepComponentOptions = {}): OmoSenpiComponent {
  const env = options.env ?? process.env
  const nodeExecutable = options.nodeExecutable ?? process.execPath
  const resolveCwd = options.resolveCwd ?? (() => process.cwd())
  const resolveEntry = options.resolveEntry ?? resolvePackagedAstGrepEntry

  return {
    name: AST_GREP_COMPONENT_NAME,
    register(pi: SenpiExtensionAPI, ctx: ComponentContext): void {
      if (typeof pi.registerMcpServer !== "function") {
        ctx.logger.info("omo-senpi ast-grep skipped: senpi ExtensionAPI does not expose registerMcpServer", {
          component: AST_GREP_COMPONENT_NAME,
        })
        return
      }

      const entry = resolveEntry()
      const entryStat = statSync(entry, { throwIfNoEntry: false })
      if (entryStat === undefined || !entryStat.isFile()) {
        ctx.logger.warn("omo-senpi ast-grep skipped: staged MCP runtime is missing", {
          component: AST_GREP_COMPONENT_NAME,
          entry,
        })
        return
      }

      pi.registerMcpServer(AST_GREP_MCP_SERVER_NAME, {
        type: "stdio",
        command: nodeExecutable,
        args: [entry, "mcp"],
        // The runtime reads its own configuration from the folder it starts in; the project comes in the environment.
        cwd: dirname(entry),
        env: {
          ...forwardedEnv(env),
          [PROJECT_CWD_ENV]: env[PROJECT_CWD_ENV] ?? resolveCwd(),
          [BUN_BE_BUN_ENV]: "1",
        },
        enabled: true,
        lifecycle: "lazy",
        // The three tools cost ~2K prompt tokens per request and ~1.6% of sessions call them. Search
        // exposure keeps them out of the resident tool list; the ast-grep skill names them so a
        // by-name call activates them on first use.
        exposure: "search",
      })
    },
  }
}

function forwardedEnv(env: Record<string, string | undefined>): Record<string, string> {
  const forwarded: Record<string, string> = {}
  for (const name of FORWARDED_ENV) {
    const value = env[name]
    if (value !== undefined) forwarded[name] = value
  }
  for (const name of FORWARDED_LOCATIONS) {
    const path = env[name]?.trim()
    if (path && isAbsolute(path)) forwarded[name] = path
  }
  // Node's fetch ignores the proxy variables unless this is set; Bun always reads them.
  if (env["HTTPS_PROXY"] || env["https_proxy"]) forwarded["NODE_USE_ENV_PROXY"] = "1"
  return forwarded
}

function resolvePackagedAstGrepEntry(importerUrl: string = import.meta.url): string {
  const packagedEntry = fileURLToPath(new URL("../runtime/ast-grep-mcp/cli.js", importerUrl))
  if (existsSync(packagedEntry)) return packagedEntry

  const sourceTreeEntry = fileURLToPath(new URL("../../../plugin/runtime/ast-grep-mcp/cli.js", importerUrl))
  return existsSync(sourceTreeEntry) ? sourceTreeEntry : packagedEntry
}
