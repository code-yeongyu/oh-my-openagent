import { pathToFileURL } from "node:url"

import { CLIENT_SETTINGS, workspaceFoldersFor } from "./server-requests.js"
import { LspClientTransport } from "./transport.js"

interface InitializeCapabilities {
  readonly diagnosticProvider?: unknown
  readonly documentFormattingProvider?: unknown
  readonly executeCommandProvider?: { readonly commands?: readonly string[] }
}

export const TYPESCRIPT_TSSERVER_REQUEST = "typescript.tsserverRequest"

function supportsDiagnosticPull(capabilities: InitializeCapabilities | undefined): boolean {
  if (capabilities === undefined) return false
  return Object.hasOwn(capabilities, "diagnosticProvider")
}

/**
 * Reads the whole-document formatting capability the server advertised at initialize time.
 *
 * The provider is either a boolean or an options object, and an explicit `false` means the
 * server refuses the request, so both shapes are checked instead of mere key presence.
 */
function supportsDocumentFormatting(capabilities: InitializeCapabilities | undefined): boolean {
  if (capabilities === undefined) return false
  const provider = capabilities.documentFormattingProvider
  if (provider === undefined || provider === null || provider === false) return false
  return provider === true || typeof provider === "object"
}

export class LspClientConnection extends LspClientTransport {
  protected supportsTypeScriptServerRequests = false

  async initialize(): Promise<void> {
    const rootUri = pathToFileURL(this.root).href
    const result = await this.sendRequest<{ readonly capabilities?: InitializeCapabilities }>(
      "initialize",
      {
        processId: process.pid,
        rootUri,
        rootPath: this.root,
        workspaceFolders: workspaceFoldersFor(this.root),
        capabilities: {
          textDocument: {
            hover: { contentFormat: ["markdown", "plaintext"] },
            definition: { linkSupport: true },
            references: {},
            documentSymbol: { hierarchicalDocumentSymbolSupport: true },
            publishDiagnostics: {},
            formatting: { dynamicRegistration: false },
            rename: {
              prepareSupport: true,
              prepareSupportDefaultBehavior: 1,
            },
            codeAction: {
              codeActionLiteralSupport: {
                codeActionKind: {
                  valueSet: [
                    "quickfix",
                    "refactor",
                    "refactor.extract",
                    "refactor.inline",
                    "refactor.rewrite",
                    "source",
                    "source.organizeImports",
                    "source.fixAll",
                  ],
                },
              },
              isPreferredSupport: true,
              disabledSupport: true,
              dataSupport: true,
              resolveSupport: {
                properties: ["edit", "command"],
              },
            },
          },
          workspace: {
            symbol: {},
            workspaceFolders: true,
            configuration: true,
            ...(this.hasWorkspaceApplyEditHandler() ? { applyEdit: true } : {}),
            workspaceEdit: {
              documentChanges: true,
              resourceOperations: ["create", "rename", "delete"],
            },
          },
        },
        initializationOptions: this.server.initialization,
      },
      { timeoutMs: this.initializeTimeoutMs },
    )
    this.setDiagnosticPullSupported(supportsDiagnosticPull(result?.capabilities))
    this.setDocumentFormattingSupported(supportsDocumentFormatting(result?.capabilities))
    const commands = result?.capabilities?.executeCommandProvider?.commands
    this.supportsTypeScriptServerRequests = Array.isArray(commands) && commands.includes(TYPESCRIPT_TSSERVER_REQUEST)
    await this.sendNotification("initialized", {})
    await this.sendNotification("workspace/didChangeConfiguration", {
      settings: CLIENT_SETTINGS,
    })
  }
}
