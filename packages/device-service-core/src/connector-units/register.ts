import { existsSync } from "node:fs"
import { join } from "node:path"

import { type ColdWakeHost, removeIfPresent } from "../cold-wake/host.ts"
import { connectorLaunch } from "./launch.ts"
import { startLaunchd, stopLaunchd } from "./launchd.ts"
import { CONNECTOR_ID, type ConnectorRecord, readConnectorRecords, type SkippedRecord } from "./record.ts"
import { type ConnectorState, failedAt, firstLine, type RemoveOutcome, step, stepFailed } from "./state.ts"
import { startSystemd, stopSystemd } from "./systemd.ts"

// omo#16610: one user unit per connector bundle. Acceptance 2: a connector that cannot start (its bundle missing, the
// service manager refusing it, its process exiting) is that connector's state, never a thrown error, and the others
// still register.

export type RegisterOutcome = {
  readonly connectors: readonly ConnectorState[]
  readonly skipped: readonly SkippedRecord[]
}

type LaunchOptions = {
  readonly bun: string
  readonly env: Readonly<Record<string, string | undefined>>
}

/** Registers every record in `recordsDir`; one that fails is reported in its own row. */
export async function registerConnectors(
  host: ColdWakeHost,
  recordsDir: string,
  options: LaunchOptions & {
    /** Linux: keep the user's manager running without a login session, when the owner allows it (`loginctl enable-linger`). */
    readonly linger?: boolean
  },
): Promise<RegisterOutcome> {
  const { records, skipped } = readConnectorRecords(recordsDir)
  if (host.platform === "linux" && options.linger === true && records.length > 0) {
    const refused = await linger(host)
    if (refused !== undefined) return { connectors: records.map((record) => ({ id: record.id, ...refused })), skipped }
  }
  const connectors: ConnectorState[] = []
  for (const record of records) connectors.push(await registerOne(host, record, options))
  return { connectors, skipped }
}

async function linger(host: ColdWakeHost) {
  try {
    const lingered = await step("linger", () => host.run(["loginctl", "enable-linger"]))
    if (lingered.exitCode !== 0) failedAt("linger", firstLine(lingered.output))
    return undefined
  } catch (error) {
    return stepFailed(error)
  }
}

async function registerOne(
  host: ColdWakeHost,
  record: ConnectorRecord,
  options: LaunchOptions,
): Promise<ConnectorState> {
  if (!existsSync(record.bundle)) return { id: record.id, state: "missing", detail: "bundle not found" }
  try {
    const launch = await step("launch", () => connectorLaunch(record, options))
    return await (host.platform === "darwin" ? startLaunchd(host, launch) : startSystemd(host, launch))
  } catch (error) {
    return { id: record.id, ...stepFailed(error) }
  }
}

/**
 * Stops one connector, then deletes its unit and its record in `recordsDir`, so the next registration pass does not
 * bring it back. A stop that fails keeps both, and says so. Removing a connector is not a revoke: the vault's broker
 * refuses its key.
 */
export async function removeConnector(host: ColdWakeHost, recordsDir: string, id: string): Promise<RemoveOutcome> {
  if (!CONNECTOR_ID.test(id)) return { state: "failed", step: "id", detail: "not a connector id" }
  try {
    const stopped = await (host.platform === "darwin" ? stopLaunchd(host, id) : stopSystemd(host, id))
    if (stopped.state === "failed") return stopped
    const record = await step("record", () => removeIfPresent(join(recordsDir, `${id}.json`)))
    return { state: stopped.state === "removed" || record ? "removed" : "absent" }
  } catch (error) {
    return stepFailed(error)
  }
}
