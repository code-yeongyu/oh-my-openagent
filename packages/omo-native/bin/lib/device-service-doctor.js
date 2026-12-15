// @ts-check
// omo#16122, omo#16139: non-blocking device-service diagnostics for the doctor command.
// Emits findings only when a real defect is observed (the instance's Windows task in \OmO disabled, or a staged
// device-service release newer than the running version), so healthy output stays silent. The state dir, the task
// query and the staged-release read are device-service-core's own (readDeviceServiceDiagnostics, bundled into
// device-service-diagnostics.generated.js), so the doctor reads exactly what the service and `omo remote status` read.
import { readDeviceServiceDiagnostics } from "./device-service-diagnostics.generated.js"
import { finding } from "./diagnostics-findings.js"

/** @typedef {import("../../device-service-diagnostics").DeviceServiceDiagnostics} DeviceServiceDiagnostics */

/**
 * @param {{ env?: NodeJS.ProcessEnv; homeDir?: string; platform?: NodeJS.Platform; read?: (options: { env?: NodeJS.ProcessEnv; home?: string; platform?: NodeJS.Platform }) => DeviceServiceDiagnostics | Promise<DeviceServiceDiagnostics> }} [options]
 */
export async function deviceServiceDoctorFindings(options = {}) {
  const read = options.read ?? readDeviceServiceDiagnostics
  const diagnostics = await read({
    ...(options.env === undefined ? {} : { env: options.env }),
    ...(options.homeDir === undefined ? {} : { home: options.homeDir }),
    ...(options.platform === undefined ? {} : { platform: options.platform }),
  })
  const findings = []
  if (diagnostics.taskState === "disabled") {
    findings.push(
      finding(
        "daemon",
        "warn",
        `Device service: the device service's scheduled task (\\OmO\\${diagnostics.task}) is disabled (re-enable with: ${diagnostics.enableCommand})`,
        { task_state: "disabled", command: diagnostics.enableCommand },
      ),
    )
  }
  const pending = diagnostics.pendingUpdate
  if (pending !== undefined) {
    findings.push(
      finding(
        "daemon",
        "warn",
        `Device service: downloaded version ${pending.downloadedVersion} is newer than running version ${pending.runningVersion}${pending.status === undefined ? "" : ` (update ${pending.status}${pending.reason === undefined ? "" : `: ${pending.reason}`})`} (run omo remote bootstrap to apply)`,
        {
          running_version: pending.runningVersion,
          downloaded_version: pending.downloadedVersion,
          ...(pending.status === undefined ? {} : { update_status: pending.status }),
          ...(pending.reason === undefined ? {} : { update_reason: pending.reason }),
        },
      ),
    )
  }
  return findings
}
