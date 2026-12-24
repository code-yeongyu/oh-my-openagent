import {
  formatServerLookupError,
  isDirectoryPath,
  resolveReadablePathInsideContext,
  withLspClient,
} from "../lsp/client-wrapper.js"
import { DEFAULT_MAX_DIAGNOSTICS } from "../lsp/constants.js"
import { effectiveExtension } from "../lsp/effective-extension.js"
import { LspServerLookupError } from "../lsp/errors.js"
import { unclaimedExtensionLookup } from "../lsp/server-resolution.js"
import type { BunProjectChecksOptions } from "../lsp/bun-project-checks.js"
import { aggregateDiagnosticsForDirectory } from "../lsp/directory-diagnostics.js"
import { filterDiagnosticsBySeverity, formatDiagnostic } from "../lsp/formatters.js"
import { inferExtensionFromDirectory } from "../lsp/infer-extension.js"
import type { Diagnostic } from "../lsp/types.js"
import { missingDependencyResult } from "../missing-dependency-result.js"
import { runBunDirectoryDiagnostics } from "./bun-directory-diagnostics.js"
import { clientOptions, requireString, severityFilter } from "./parameters.js"
import { text } from "./result.js"
import type { LspDiagnosticsDetails, ToolExecutionResult } from "./types.js"

function asDiagnosticArray(result: { items?: Diagnostic[] } | Diagnostic[] | null | undefined): Diagnostic[] {
  if (!result) return []
  if (Array.isArray(result)) return result
  return result.items ?? []
}

export async function executeLspDiagnostics(
  params: Record<string, unknown>,
  signal?: AbortSignal,
  bunOptions: BunProjectChecksOptions = {},
): Promise<ToolExecutionResult> {
  const filePath = requireString(params, "filePath")
  const severity = severityFilter(params)

  try {
    const absPath = resolveReadablePathInsideContext(filePath)
    if (isDirectoryPath(absPath)) {
      const extension = inferExtensionFromDirectory(absPath)
      if (!extension) {
        const message = `No supported source files found in directory: ${absPath}`
        const details: LspDiagnosticsDetails = {
          filePath,
          severity,
          mode: "directory",
          diagnostics: [],
          totalDiagnostics: 0,
          truncated: false,
          error: message,
          errorKind: "no_files",
        }
        return text(message, details)
      }

      const bun = await runBunDirectoryDiagnostics(absPath, extension, severity, signal, bunOptions)
      if (bun !== undefined) {
        const details: LspDiagnosticsDetails = {
          filePath,
          severity,
          mode: "directory",
          diagnostics: [...bun.diagnostics],
          totalDiagnostics: bun.diagnostics.length,
          truncated: bun.diagnostics.length > DEFAULT_MAX_DIAGNOSTICS,
          projectCommands: [...bun.projectCommands],
        }
        return text(bun.output, details)
      }

      const output = await aggregateDiagnosticsForDirectory(
        absPath,
        extension,
        severity,
        undefined,
        signal === undefined ? {} : { signal },
      )
      const details: LspDiagnosticsDetails = {
        filePath,
        severity,
        mode: "directory",
        diagnostics: [],
        totalDiagnostics: output.totalDiagnostics,
        truncated: false,
        fileFailures: [...output.fileFailures],
        ...(output.unconfirmedFiles.length ? { unconfirmedFiles: output.unconfirmedFiles } : {}),
      }
      return text(output.output, details)
    }

    const result = await withLspClient(
      filePath,
      async (client, _workspaceRoot, resolvedFilePath) =>
        client.diagnostics(resolvedFilePath, signal, { recompute: params["recompute"] === true }),
      "diagnostics",
      clientOptions(signal),
    )
    if (result.transientError) {
      const message = result.transientError.message
      const details: LspDiagnosticsDetails = {
        filePath,
        severity,
        mode: "file",
        diagnostics: [],
        totalDiagnostics: 0,
        truncated: false,
        error: message,
        errorKind: result.transientError.kind,
      }
      return text(message, details, true)
    }

    const diagnostics = filterDiagnosticsBySeverity(asDiagnosticArray(result), severity)
    const total = diagnostics.length
    const truncated = total > DEFAULT_MAX_DIAGNOSTICS
    const limited = truncated ? diagnostics.slice(0, DEFAULT_MAX_DIAGNOSTICS) : diagnostics
    const found =
      total === 0
        ? "No diagnostics found"
        : [
            ...(truncated ? [`Found ${total} diagnostics (showing first ${DEFAULT_MAX_DIAGNOSTICS}):`] : []),
            ...limited.map(formatDiagnostic),
          ].join("\n")
    const output = result.unconfirmed === undefined ? found : `${result.unconfirmed.message}\n${found}`
    const details: LspDiagnosticsDetails = {
      filePath,
      severity,
      mode: "file",
      diagnostics: diagnostics.map((diagnostic) => ({ file: absPath, diagnostic })),
      totalDiagnostics: total,
      truncated,
      ...(result.unconfirmed === undefined ? {} : { unconfirmed: result.unconfirmed.message }),
      ...(result.unpublished === undefined ? {} : { unpublished: result.unpublished }),
    }
    return text(output, details)
  } catch (error) {
    const missingDependency = missingDependencyResult(error, fileFailureDetails(filePath, severity))
    if (missingDependency) return missingDependency
    throw error
  }
}

/**
 * The answer {@link executeLspDiagnostics} gives a file whose extension no server claims, decided from config
 * alone; undefined for any other input. A caller that only proxies the tool can return it without starting the
 * process that would serve the request.
 */
export function unclaimedFileDiagnostics(params: Record<string, unknown>): ToolExecutionResult | undefined {
  const filePath = params["filePath"]
  if (typeof filePath !== "string" || filePath.length === 0) return undefined
  const absPath = resolveReadablePathInsideContext(filePath)
  if (isDirectoryPath(absPath)) return undefined
  const lookup = unclaimedExtensionLookup(effectiveExtension(absPath))
  if (lookup === undefined) return undefined
  const error = new LspServerLookupError(formatServerLookupError(lookup), lookup)
  return missingDependencyResult(error, fileFailureDetails(filePath, severityFilter(params))) ?? undefined
}

function fileFailureDetails(
  filePath: string,
  severity: LspDiagnosticsDetails["severity"],
): Omit<LspDiagnosticsDetails, "error" | "errorKind"> {
  return { filePath, severity, mode: "file", diagnostics: [], totalDiagnostics: 0, truncated: false }
}
