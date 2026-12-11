import { contextCwd } from "../request-context.js"
import { getDisabledServerIds, getMergedServers } from "./config-loader.js"
import { withHostJsRuntime } from "./host-js-runtime.js"
import { nativeTypescriptCommand, nativeTypescriptSearchDirectory } from "./native-typescript.js"
import { BUILTIN_SERVERS, LSP_INSTALL_HINTS } from "./server-definitions.js"
import { isServerInstalled, resolveServerBinary } from "./server-installation.js"
import type { ServerLookupResult } from "./types.js"

/**
 * Replaces the command name with the absolute binary path so the client spawns the exact
 * binary that was resolved -- in particular a repo-local one that is absent from PATH.
 */
function withResolvedCommand(command: string[], binaryPath: string): string[] {
  return [binaryPath, ...command.slice(1)]
}

function usesBuiltinCommand(id: string, command: string[]): boolean {
  const builtin = BUILTIN_SERVERS[id]?.command
  return (
    builtin !== undefined &&
    builtin.length === command.length &&
    builtin.every((part, index) => part === command[index])
  )
}

/**
 * Picks the server for `ext`. `targetPath` is the file or directory being served; when given, a
 * TypeScript 7 compiler is looked up from that target's project instead of the request cwd, so a
 * monorepo package on TypeScript 7 is served by its own `tsc` while the session sits at the root.
 */
export function findServerForExtension(ext: string, targetPath?: string): ServerLookupResult {
  const servers = getMergedServers()
  const workingDirectory = contextCwd()
  const searchDirectory = nativeTypescriptSearchDirectory(targetPath, workingDirectory)

  for (const server of servers) {
    if (!server.extensions.includes(ext)) continue
    const nativeTypescript = nativeTypescriptCommand(server, searchDirectory)
    if (nativeTypescript !== null) {
      // The builtin initialization is typescript-language-server's option set; tsc gets only
      // what a config file supplied.
      return {
        status: "found",
        server: {
          id: server.id,
          command: withHostJsRuntime(server.id, nativeTypescript),
          extensions: server.extensions,
          priority: server.priority,
          ...(server.env === undefined ? {} : { env: server.env }),
          ...(server.configuredInitialization === undefined ? {} : { initialization: server.configuredInitialization }),
        },
      }
    }
    const binaryPath = resolveServerBinary(server.command, workingDirectory)
    if (binaryPath !== null) {
      const resolvedServer = {
        id: server.id,
        command: usesBuiltinCommand(server.id, server.command)
          ? withHostJsRuntime(server.id, withResolvedCommand(server.command, binaryPath))
          : withResolvedCommand(server.command, binaryPath),
        extensions: server.extensions,
        priority: server.priority,
      }
      if (server.env !== undefined) {
        return {
          status: "found",
          server: {
            ...resolvedServer,
            env: server.env,
            ...(server.initialization === undefined ? {} : { initialization: server.initialization }),
          },
        }
      }
      return {
        status: "found",
        server: {
          ...resolvedServer,
          ...(server.initialization === undefined ? {} : { initialization: server.initialization }),
        },
      }
    }
  }

  for (const server of servers) {
    if (server.extensions.includes(ext)) {
      const installHint = LSP_INSTALL_HINTS[server.id] ?? `Install '${server.command[0]}' and ensure it's in your PATH`
      return {
        status: "not_installed",
        server: {
          id: server.id,
          command: server.command,
          extensions: server.extensions,
        },
        installHint,
        searchedFrom: workingDirectory,
      }
    }
  }

  return notConfiguredLookup(ext, servers)
}

type NotConfiguredLookup = Extract<ServerLookupResult, { status: "not_configured" }>

/**
 * The `not_configured` lookup {@link findServerForExtension} gives an extension no merged server claims,
 * decided from config alone (no binary probing); undefined when some server claims it.
 */
export function unclaimedExtensionLookup(ext: string): NotConfiguredLookup | undefined {
  const servers = getMergedServers()
  return servers.some((server) => server.extensions.includes(ext)) ? undefined : notConfiguredLookup(ext, servers)
}

function notConfiguredLookup(ext: string, servers: readonly { readonly id: string }[]): NotConfiguredLookup {
  return {
    status: "not_configured",
    extension: ext,
    availableServers: [...new Set(servers.map((s) => s.id))],
  }
}

export interface ServerStatus {
  id: string
  installed: boolean
  extensions: string[]
  disabled: boolean
  source: string
  priority: number
}

export function getAllServers(): ServerStatus[] {
  const servers = getMergedServers()
  const disabled = getDisabledServerIds()
  const workingDirectory = contextCwd()
  const nativeSearchDirectory = nativeTypescriptSearchDirectory(undefined, workingDirectory)

  const result: ServerStatus[] = []
  const seen = new Set<string>()

  for (const server of servers) {
    if (seen.has(server.id)) continue
    result.push({
      id: server.id,
      installed:
        isServerInstalled(server.command, workingDirectory) ||
        nativeTypescriptCommand(server, nativeSearchDirectory) !== null,
      extensions: server.extensions,
      disabled: false,
      source: server.source,
      priority: server.priority,
    })
    seen.add(server.id)
  }

  for (const id of disabled) {
    if (seen.has(id)) continue
    const builtin = BUILTIN_SERVERS[id]
    result.push({
      id,
      installed: builtin ? isServerInstalled(builtin.command, workingDirectory) : false,
      extensions: builtin?.extensions ?? [],
      disabled: true,
      source: "disabled",
      priority: 0,
    })
  }

  return result
}
