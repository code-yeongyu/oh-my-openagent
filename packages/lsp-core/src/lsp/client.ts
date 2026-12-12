import { resolve } from "node:path"
import { pathToFileURL } from "node:url"

import { LspClientDiagnostics, type LspClientOptions } from "./client-diagnostics.js"
import type {
  DocumentSymbol,
  FormattingOptions,
  Location,
  LocationLink,
  PrepareRenameDefaultBehavior,
  PrepareRenameResult,
  Range,
  ResolvedServer,
  SymbolInfo,
  TextEdit,
  WorkspaceEdit,
} from "./types.js"
import type { LspRenameResult, WorkspaceEditCommitIo } from "./workspace-edit-types.js"
import { WorkspaceMutationController } from "./workspace-mutation-controller.js"

export type { LspClientOptions, LspDiagnosticsResult } from "./client-diagnostics.js"

export class LspClient extends LspClientDiagnostics {
  private readonly workspaceMutations: WorkspaceMutationController

  constructor(root: string, server: ResolvedServer, options: LspClientOptions = {}) {
    super(root, server, options)
    this.workspaceMutations = new WorkspaceMutationController(root, this.documents)
    this.setWorkspaceApplyEditHandler((params) => this.workspaceMutations.handleApplyEdit(params))
  }

  async openFile(filePath: string): Promise<void> {
    const absPath = this.resolveWorkspacePath(filePath)
    await this.documents.openFile(absPath)
  }

  getOpenDocumentVersion(filePath: string): number | undefined {
    return this.documents.getVersion(this.resolveWorkspacePath(filePath))
  }

  setWorkspaceEditIo(io: Partial<WorkspaceEditCommitIo>): void {
    this.workspaceMutations.setIo(io)
  }

  async definition(
    filePath: string,
    line: number,
    character: number,
    signal?: AbortSignal,
  ): Promise<Location | LocationLink | Array<Location | LocationLink> | null> {
    const absPath = this.resolveWorkspacePath(filePath)
    await this.openFile(absPath)
    const options = signal === undefined ? {} : { signal }
    return this.sendRequest<Location | LocationLink | Array<Location | LocationLink> | null>(
      "textDocument/definition",
      {
        textDocument: { uri: pathToFileURL(absPath).href },
        position: { line: line - 1, character },
      },
      options,
    )
  }

  async references(
    filePath: string,
    line: number,
    character: number,
    includeDeclaration = true,
    signal?: AbortSignal,
  ): Promise<Location[]> {
    const absPath = this.resolveWorkspacePath(filePath)
    await this.openFile(absPath)
    const options = signal === undefined ? {} : { signal }
    return this.sendRequest<Location[]>(
      "textDocument/references",
      {
        textDocument: { uri: pathToFileURL(absPath).href },
        position: { line: line - 1, character },
        context: { includeDeclaration },
      },
      options,
    )
  }

  async documentSymbols(filePath: string, signal?: AbortSignal): Promise<Array<DocumentSymbol | SymbolInfo>> {
    const absPath = this.resolveWorkspacePath(filePath)
    await this.openFile(absPath)
    const options = signal === undefined ? {} : { signal }
    return this.sendRequest<Array<DocumentSymbol | SymbolInfo>>(
      "textDocument/documentSymbol",
      {
        textDocument: { uri: pathToFileURL(absPath).href },
      },
      options,
    )
  }

  /**
   * Requests whole-document formatting edits, returning null when the server never advertised the
   * capability so callers can report unavailability instead of surfacing a method-not-found error.
   */
  async formatDocument(filePath: string, options: FormattingOptions, signal?: AbortSignal): Promise<TextEdit[] | null> {
    if (!this.isDocumentFormattingSupported()) return null
    const absPath = this.resolveWorkspacePath(filePath)
    await this.openFile(absPath)
    const requestOptions = signal === undefined ? {} : { signal }
    const edits = await this.sendRequest<TextEdit[] | null>(
      "textDocument/formatting",
      {
        textDocument: { uri: pathToFileURL(absPath).href },
        options,
      },
      requestOptions,
    )
    return edits ?? []
  }

  async workspaceSymbols(query: string, signal?: AbortSignal): Promise<SymbolInfo[]> {
    const options = signal === undefined ? {} : { signal }
    return this.sendRequest<SymbolInfo[]>("workspace/symbol", { query }, options)
  }

  async prepareRename(
    filePath: string,
    line: number,
    character: number,
    signal?: AbortSignal,
  ): Promise<PrepareRenameResult | PrepareRenameDefaultBehavior | Range | null> {
    const absPath = this.resolveWorkspacePath(filePath)
    await this.openFile(absPath)
    const options = signal === undefined ? {} : { signal }
    return this.sendRequest<PrepareRenameResult | PrepareRenameDefaultBehavior | Range | null>(
      "textDocument/prepareRename",
      {
        textDocument: { uri: pathToFileURL(absPath).href },
        position: { line: line - 1, character },
      },
      options,
    )
  }

  async rename(
    filePath: string,
    line: number,
    character: number,
    newName: string,
    signal?: AbortSignal,
  ): Promise<LspRenameResult> {
    const absPath = this.resolveWorkspacePath(filePath)
    await this.openFile(absPath)
    const acquired = this.workspaceMutations.acquire(signal)
    if (!acquired.success) return { edit: null, apply: acquired.result }
    const preCommitSignal = createPreCommitAbortSignal(signal, () =>
      this.workspaceMutations.isBeforeCommit(acquired.lease),
    )
    try {
      const renameParams = {
        textDocument: { uri: pathToFileURL(absPath).href },
        position: { line: line - 1, character },
        newName,
      }
      const edit =
        preCommitSignal === undefined
          ? await this.sendRequest<WorkspaceEdit | null>("textDocument/rename", renameParams)
          : await this.sendRequest<WorkspaceEdit | null>("textDocument/rename", renameParams, {
              signal: preCommitSignal.signal,
            })
      return await this.workspaceMutations.reconcileRename(acquired.lease, edit)
    } finally {
      preCommitSignal?.dispose()
      this.workspaceMutations.release(acquired.lease)
    }
  }

  private resolveWorkspacePath(filePath: string): string {
    return resolve(this.root, filePath)
  }
}

function createPreCommitAbortSignal(
  source: AbortSignal | undefined,
  isBeforeCommit: () => boolean,
): { readonly signal: AbortSignal; readonly dispose: () => void } | undefined {
  if (!source) return undefined
  const controller = new AbortController()
  const onAbort = (): void => {
    if (isBeforeCommit() && !controller.signal.aborted) controller.abort(preCommitAbortReason(source))
  }
  if (source.aborted) onAbort()
  else source.addEventListener("abort", onAbort, { once: true })
  return {
    signal: controller.signal,
    dispose: () => source.removeEventListener("abort", onAbort),
  }
}

function preCommitAbortReason(source: AbortSignal): Error {
  const reason = source.reason
  if (reason instanceof Error && reason.name !== "AbortError") return reason
  return new Error("LSP request cancelled before workspace edit commit")
}
