import { loadCoverageRuntime } from "./category-coverage.js"
import { finding } from "./diagnostics-findings.js"
import { nativePluginRoot } from "./package-paths.js"

/**
 * @param {{ cwd?: string, env?: Record<string, string | undefined>, pluginRoot?: string, loadRuntime?: () => Promise<any> }} [options]
 * @returns {Promise<import("./diagnostics-contract").DiagnosticFinding[]>}
 */
export async function doctorConfigFindings(options = {}) {
  try {
    const runtime = await (options.loadRuntime?.() ??
      loadCoverageRuntime(options.pluginRoot ?? nativePluginRoot(options.env)))
    return [...runtime.configDoctorFindings({ cwd: options.cwd ?? process.cwd(), env: options.env ?? process.env })]
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return [
      finding("config.diagnostics", "warn", `config: diagnostics unavailable: ${message}`, {
        state: "diagnostics_unavailable",
        reason: message,
      }),
    ]
  }
}
