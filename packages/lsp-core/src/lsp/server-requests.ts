import { pathToFileURL } from "node:url"

import type { JsonRpcConnection } from "./json-rpc-connection.js"

/**
 * The settings omo holds as an LSP client: pushed once with `workspace/didChangeConfiguration`
 * and read back by `workspace/configuration`, so both answers always agree.
 */
export const CLIENT_SETTINGS: Readonly<Record<string, unknown>> = { json: { validate: { enable: true } } }

interface WorkspaceFolder {
  readonly uri: string
  readonly name: string
}

/** The one workspace folder omo opens a server on, sent at initialize and on `workspace/workspaceFolders`. */
export function workspaceFoldersFor(root: string): readonly WorkspaceFolder[] {
  return [{ uri: pathToFileURL(root).href, name: "workspace" }]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/**
 * Answers one `workspace/configuration` item. LSP 3.17: the slot is the value at the dotted
 * `section` path, the whole settings without a section, and `null` when the client has no value.
 * An empty object instead of `null` makes strict servers (Roslyn/Razor) exit on startup (#16501).
 */
export function resolveConfigurationSection(settings: Readonly<Record<string, unknown>>, section: unknown): unknown {
  if (typeof section !== "string" || section === "") return settings
  let current: unknown = settings
  for (const key of section.split(".")) {
    if (!isRecord(current) || !Object.hasOwn(current, key)) return null
    current = current[key]
  }
  return current ?? null
}

function configurationItems(params: unknown): readonly unknown[] {
  return isRecord(params) && Array.isArray(params["items"]) ? params["items"] : []
}

/**
 * Registers a spec-valid reply for every server-to-client request omo can receive. A request the
 * client advertised (or that has no client-side meaning) must never come back `MethodNotFound`.
 */
export function registerServerRequestHandlers(connection: JsonRpcConnection, root: string): void {
  connection.onRequest("workspace/configuration", (params) =>
    configurationItems(params).map((item) =>
      resolveConfigurationSection(CLIENT_SETTINGS, isRecord(item) ? item["section"] : undefined),
    ),
  )
  connection.onRequest("workspace/workspaceFolders", () => workspaceFoldersFor(root))
  connection.onRequest("client/registerCapability", () => null)
  connection.onRequest("client/unregisterCapability", () => null)
  connection.onRequest("window/workDoneProgress/create", () => null)
  connection.onRequest("window/showMessageRequest", () => null)
}
