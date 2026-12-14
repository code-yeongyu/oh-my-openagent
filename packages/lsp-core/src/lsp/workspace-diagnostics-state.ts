import type { TimerProvider } from "./timer-provider.js"
import type { Diagnostic } from "./types.js"

export interface DiagnosticDocument {
  readonly path: string
  readonly uri: string
  version: number
  generation: number
  publishGeneration: number
  lastPublish?: PublishedDiagnostics
  pullCache?: PullDiagnosticsCache
  readonly waiters: Set<() => void>
}

interface PublishedDiagnostics {
  readonly diagnostics: readonly Diagnostic[]
  readonly documentGenerationAtArrival: number
  readonly arrivedAt: number
  readonly version?: number
}

interface PullDiagnosticsCache {
  readonly documentVersion: number
  readonly diagnostics: readonly Diagnostic[]
  readonly resultId?: string
}

export interface DiagnosticSnapshot {
  readonly document: DiagnosticDocument
  readonly uri: string
  readonly version: number
  readonly documentGeneration: number
  readonly publishGeneration: number
}

export interface PullDiagnosticsReport {
  readonly diagnostics: readonly Diagnostic[]
  readonly kind: "full"
  readonly resultId?: string
}

type PushDiagnosticsResolution =
  | { readonly status: "ready"; readonly diagnostics: readonly Diagnostic[] }
  | { readonly status: "wait"; readonly waitMs: number }
  | { readonly status: "missing" }

export class WorkspaceDiagnosticsState {
  constructor(
    private readonly findDocument: (filePath: string) => DiagnosticDocument | undefined,
    private readonly findByUri: (uri: string) => DiagnosticDocument | undefined,
    private readonly options: {
      readonly timer: TimerProvider
      readonly versionlessPublishQuiescenceMs: number
    },
  ) {}

  getStoredDiagnostics(uri: string): readonly Diagnostic[] {
    const state = this.findByUri(uri)
    return state?.lastPublish?.diagnostics ?? state?.pullCache?.diagnostics ?? []
  }

  captureDiagnosticSnapshot(filePath: string): DiagnosticSnapshot | null {
    const document = this.findDocument(filePath)
    if (!document) return null
    return {
      document,
      uri: document.uri,
      version: document.version,
      documentGeneration: document.generation,
      publishGeneration: document.publishGeneration,
    }
  }

  isCurrentSnapshot(snapshot: DiagnosticSnapshot): boolean {
    const document = snapshot.document
    return (
      this.findByUri(snapshot.uri) === document &&
      document.version === snapshot.version &&
      document.generation === snapshot.documentGeneration
    )
  }

  getPullCache(snapshot: DiagnosticSnapshot): PullDiagnosticsCache | null {
    const cache = snapshot.document.pullCache
    return cache?.documentVersion === snapshot.version ? cache : null
  }

  recordPullDiagnostics(snapshot: DiagnosticSnapshot, report: PullDiagnosticsReport): void {
    snapshot.document.pullCache = {
      documentVersion: snapshot.version,
      diagnostics: [...report.diagnostics],
      ...(report.resultId === undefined ? {} : { resultId: report.resultId }),
    }
  }

  recordPublishedDiagnostics(params: {
    readonly uri: string
    readonly diagnostics: readonly Diagnostic[]
    readonly version?: number
  }): void {
    const document = this.findByUri(params.uri)
    if (!document) return
    document.publishGeneration += 1
    document.lastPublish = {
      diagnostics: [...params.diagnostics],
      documentGenerationAtArrival: document.generation,
      arrivedAt: this.options.timer.now(),
      ...(params.version === undefined ? {} : { version: params.version }),
    }
    this.notifyWaiters(document)
  }

  resolvePushDiagnostics(snapshot: DiagnosticSnapshot): PushDiagnosticsResolution {
    const publish = snapshot.document.lastPublish
    if (!publish) return { status: "missing" }
    if (publish.version !== undefined) {
      return publish.version === snapshot.version
        ? { status: "ready", diagnostics: publish.diagnostics }
        : { status: "missing" }
    }
    if (publish.documentGenerationAtArrival < snapshot.documentGeneration) return { status: "missing" }
    const readyAt = publish.arrivedAt + this.options.versionlessPublishQuiescenceMs
    const waitMs = Math.max(0, readyAt - this.options.timer.now())
    return waitMs === 0 ? { status: "ready", diagnostics: publish.diagnostics } : { status: "wait", waitMs }
  }

  previousPublish(snapshot: DiagnosticSnapshot): PublishedDiagnostics | undefined {
    const publish = snapshot.document.lastPublish
    if (!publish) return undefined
    const earlier =
      publish.version === undefined
        ? publish.documentGenerationAtArrival < snapshot.documentGeneration
        : publish.version < snapshot.version
    return earlier ? publish : undefined
  }

  hasEarlierVersionlessCleanPublish(snapshot: DiagnosticSnapshot): boolean {
    const publish = snapshot.document.lastPublish
    return (
      publish !== undefined &&
      publish.version === undefined &&
      publish.documentGenerationAtArrival < snapshot.documentGeneration &&
      publish.diagnostics.length === 0
    )
  }

  waitForDiagnosticsActivity(snapshot: DiagnosticSnapshot, timeoutMs: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.reject(diagnosticsAbortError(signal.reason))
    const document = snapshot.document
    if (timeoutMs <= 0 || !this.isCurrentSnapshot(snapshot)) return Promise.resolve()
    // A publish can land after the caller captured the snapshot but before this waiter existed.
    if (document.publishGeneration !== snapshot.publishGeneration) return Promise.resolve()
    const timers = this.options.timer
    return new Promise((resolve, reject) => {
      const dispose = () => {
        timers.clearTimeout(timer)
        document.waiters.delete(finish)
        signal?.removeEventListener("abort", abort)
      }
      const finish = () => {
        dispose()
        resolve()
      }
      const abort = () => {
        dispose()
        reject(diagnosticsAbortError(signal?.reason))
      }
      const timer = timers.setTimeout(finish, timeoutMs)
      if (typeof timer.unref === "function") timer.unref()
      document.waiters.add(finish)
      signal?.addEventListener("abort", abort, { once: true })
    })
  }

  notifyWaiters(document: DiagnosticDocument): void {
    for (const waiter of [...document.waiters]) waiter()
  }
}

function diagnosticsAbortError(reason: unknown): Error {
  if (reason instanceof Error) return reason
  const error = new Error(typeof reason === "string" ? reason : "operation cancelled")
  error.name = "AbortError"
  return error
}
