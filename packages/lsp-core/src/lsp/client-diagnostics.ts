import { resolve } from "node:path"

import { LspClientConnection, TYPESCRIPT_TSSERVER_REQUEST } from "./connection.js"
import { LspRequestTimeoutError } from "./errors.js"
import type { TimerProvider } from "./timer-provider.js"
import { combineAbortSignals, type LspClientTimeoutOptions } from "./transport.js"
import type { Diagnostic, ResolvedServer } from "./types.js"
import type { DiagnosticSnapshot } from "./workspace-diagnostics-state.js"
import { WorkspaceDocumentState } from "./workspace-document-state.js"

const DIAGNOSTICS_FRESHNESS_TIMEOUT_MS = 3_000
const VERSIONLESS_PUBLISH_QUIESCENCE_MS = 250
const TYPESCRIPT_DIAGNOSTIC_COMMANDS = [
  "syntacticDiagnosticsSync",
  "semanticDiagnosticsSync",
  "suggestionDiagnosticsSync",
] as const

export interface LspDiagnosticsResult {
  readonly items: Diagnostic[]
  /** The server has said nothing about this file yet, so empty `items` may only mean that it is still loading. */
  readonly unpublished?: true
  /** A push-only server's last publish for an earlier edit, never a confirmed result for this one. */
  readonly unconfirmed?: {
    readonly kind: "not_republished"
    readonly message: string
  }
  readonly transientError?: {
    readonly kind: "freshness_timeout"
    readonly message: string
  }
}

export interface LspClientOptions extends LspClientTimeoutOptions {
  readonly diagnosticsFreshnessTimeoutMs?: number
  readonly versionlessPublishQuiescenceMs?: number
  readonly timerProvider?: TimerProvider
}

export class LspClientDiagnostics extends LspClientConnection {
  protected readonly documents: WorkspaceDocumentState
  private readonly diagnosticPullErrors: Error[] = []
  private readonly diagnosticsFreshnessTimeoutMs: number

  constructor(root: string, server: ResolvedServer, options: LspClientOptions) {
    super(root, server, options)
    this.diagnosticsFreshnessTimeoutMs = options.diagnosticsFreshnessTimeoutMs ?? DIAGNOSTICS_FRESHNESS_TIMEOUT_MS
    this.documents = new WorkspaceDocumentState(
      (method, params) => this.sendNotification(method, params),
      (uri) => this.diagnosticsStore.delete(uri),
      {
        timerProvider: this.timerProvider,
        versionlessPublishQuiescenceMs: options.versionlessPublishQuiescenceMs ?? VERSIONLESS_PUBLISH_QUIESCENCE_MS,
      },
    )
  }

  getDiagnosticPullErrors(): readonly Error[] {
    return this.diagnosticPullErrors
  }

  override getStoredDiagnostics(uri: string): Diagnostic[] {
    return [...this.documents.diagnostics.getStoredDiagnostics(uri)]
  }

  protected override handlePublishDiagnostics(params: {
    readonly uri: string
    readonly diagnostics: readonly Diagnostic[]
    readonly version?: number
  }): void {
    super.handlePublishDiagnostics(params)
    this.documents.diagnostics.recordPublishedDiagnostics(params)
  }

  private isUnsupportedDiagnosticPullError(error: unknown): boolean {
    if (!(error instanceof Error)) return false
    const code = "code" in error && typeof error.code === "number" ? error.code : undefined
    if (code === -32601) return true
    return /unsupported|not supported|method not found|unknown request/i.test(error.message)
  }

  private freshnessTimeout(absPath: string): LspDiagnosticsResult {
    return {
      items: [],
      transientError: {
        kind: "freshness_timeout",
        message: `Timed out waiting for fresh diagnostics for ${absPath} within ${this.diagnosticsFreshnessTimeoutMs}ms.`,
      },
    }
  }

  private async confirmCleanTypeScriptDocument(
    snapshot: DiagnosticSnapshot,
    deadlineAt: number,
    signal: AbortSignal,
  ): Promise<boolean> {
    // typescript-language-server suppresses repeated empty publishes. Its advertised command
    // queues these checks on the same tsserver that received didChange; all three must prove empty.
    for (const command of TYPESCRIPT_DIAGNOSTIC_COMMANDS) {
      const timeoutMs = deadlineAt - this.timerProvider.now()
      if (timeoutMs <= 0) return false
      try {
        const report = await this.sendRequest<{
          readonly type?: string
          readonly command?: string
          readonly success?: boolean
          readonly body?: unknown
        } | null>(
          "workspace/executeCommand",
          { command: TYPESCRIPT_TSSERVER_REQUEST, arguments: [command, { file: snapshot.uri }] },
          { timeoutMs, signal },
        )
        if (report?.type !== "response" || report.command !== command || report.success !== true) return false
        if (!Array.isArray(report.body) || report.body.length !== 0) return false
      } catch (error) {
        signal.throwIfAborted()
        // An unavailable compatibility command does not undo the normal push path.
        if (error instanceof LspRequestTimeoutError || (error instanceof Error && /^JsonRpcError\(/.test(error.name))) {
          return false
        }
        throw error
      }
    }
    return true
  }

  private async confirmCleanBeforePush(
    snapshot: DiagnosticSnapshot,
    deadlineAt: number,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const race = new AbortController()
    const combined = combineAbortSignals(signal, race.signal)
    const documents = this.documents.diagnostics
    try {
      const confirmed = await Promise.race([
        this.confirmCleanTypeScriptDocument(snapshot, deadlineAt, combined.signal),
        documents
          .waitForDiagnosticsActivity(snapshot, deadlineAt - this.timerProvider.now(), combined.signal)
          .then(() => false),
      ])
      signal?.throwIfAborted()
      return confirmed
    } finally {
      race.abort()
      combined.dispose()
    }
  }

  /** `recompute` is for a file whose last answer may be outdated because another file changed since. */
  async diagnostics(
    filePath: string,
    signal?: AbortSignal,
    options: { readonly recompute?: boolean } = {},
  ): Promise<LspDiagnosticsResult> {
    signal?.throwIfAborted()
    const absPath = resolve(this.root, filePath)
    await this.documents.openFile(absPath, options.recompute)
    const deadlineAt = this.timerProvider.now() + this.diagnosticsFreshnessTimeoutMs
    const documents = this.documents.diagnostics
    let probedDocument: DiagnosticSnapshot | undefined

    for (;;) {
      signal?.throwIfAborted()
      const snapshot = documents.captureDiagnosticSnapshot(absPath)
      if (!snapshot) return this.freshnessTimeout(absPath)
      const push = documents.resolvePushDiagnostics(snapshot)
      if (push.status === "ready") return { items: [...push.diagnostics] }

      let pushFallbackOnly = !this.isDiagnosticPullSupported()
      if (!pushFallbackOnly) {
        const cached = documents.getPullCache(snapshot)
        try {
          const remainingMs = deadlineAt - this.timerProvider.now()
          if (remainingMs <= 0) return this.freshnessTimeout(absPath)
          const report = await this.sendRequest<{
            readonly items?: Diagnostic[]
            readonly kind?: string
            readonly resultId?: string
          }>(
            "textDocument/diagnostic",
            {
              textDocument: { uri: snapshot.uri },
              ...(cached?.resultId === undefined ? {} : { previousResultId: cached.resultId }),
            },
            { timeoutMs: remainingMs, ...(signal === undefined ? {} : { signal }) },
          )
          if (!documents.isCurrentSnapshot(snapshot)) continue
          if (report.kind !== "unchanged") {
            const diagnostics = report.items ?? []
            documents.recordPullDiagnostics(snapshot, {
              kind: "full",
              diagnostics,
              ...(report.resultId === undefined ? {} : { resultId: report.resultId }),
            })
            return { items: [...diagnostics] }
          }
          if (cached !== null && cached.documentVersion === snapshot.version && cached.resultId === report.resultId) {
            return { items: [...cached.diagnostics] }
          }
        } catch (error) {
          if (this.isUnsupportedDiagnosticPullError(error)) {
            this.setDiagnosticPullSupported(false)
            // Re-capture; a publish may have landed while the pull was in flight (#9594).
            continue
          } else if (error instanceof LspRequestTimeoutError) {
            pushFallbackOnly = true
          } else {
            this.diagnosticPullErrors.push(error instanceof Error ? error : new Error(String(error)))
            throw error
          }
        }
      }

      if (!pushFallbackOnly) continue

      const probed = probedDocument?.document === snapshot.document && probedDocument.version === snapshot.version
      const remainingMs = deadlineAt - this.timerProvider.now()
      if (remainingMs <= 0) {
        // Preserve the clean fallback for servers that have never published and do not support
        // pull (#6140), never reusing a pull cache from an older document version.
        if (!this.isDiagnosticPullSupported() && snapshot.publishGeneration === 0) {
          const cached = documents.getPullCache(snapshot)
          return { items: cached === null ? [] : [...cached.diagnostics], unpublished: true }
        }
        // A failed TypeScript confirmation can mean tsserver found new errors. Keep its timeout
        // instead of reporting the earlier clean publish for the document we just probed.
        const previous = documents.previousPublish(snapshot)
        if (!this.isDiagnosticPullSupported() && !probed && previous) {
          return {
            items: [...previous.diagnostics],
            unconfirmed: {
              kind: "not_republished",
              message: `The language server did not republish diagnostics for ${absPath} within ${this.diagnosticsFreshnessTimeoutMs}ms. Its last diagnostics may not reflect the current edit.`,
            },
          }
        }
        return this.freshnessTimeout(absPath)
      }
      if (
        push.status === "missing" &&
        !this.isDiagnosticPullSupported() &&
        this.supportsTypeScriptServerRequests &&
        !probed &&
        documents.hasEarlierVersionlessCleanPublish(snapshot)
      ) {
        probedDocument = snapshot
        const confirmed = await this.confirmCleanBeforePush(snapshot, deadlineAt, signal)
        signal?.throwIfAborted()
        if (
          confirmed &&
          documents.isCurrentSnapshot(snapshot) &&
          snapshot.document.publishGeneration === snapshot.publishGeneration
        ) {
          return { items: [] }
        }
        continue
      }
      const waitMs = push.status === "wait" ? Math.min(push.waitMs, remainingMs) : remainingMs
      await documents.waitForDiagnosticsActivity(snapshot, waitMs, signal)
    }
  }
}
