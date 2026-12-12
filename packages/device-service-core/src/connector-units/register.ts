import { existsSync } from "node:fs"
import { join } from "node:path"

import { bootstrapJob, plistPath } from "../cold-wake/darwin.ts"
import { type ColdWakeHost, removeIfPresent, writeIfChanged } from "../cold-wake/host.ts"
import { unitDir } from "../cold-wake/linux.ts"
import {
  type ConnectorLaunch,
  connectorLaunch,
  connectorLaunchdLabel,
  connectorLaunchdPlist,
  connectorSystemdUnit,
  connectorSystemdUnitText,
} from "./launch.ts"
import { type ConnectorRecord, readConnectorRecords, type SkippedRecord } from "./record.ts"

// omo#16610: one user unit per connector bundle. Acceptance 2: a connector that cannot start (its bundle missing, the
// service manager refusing it) is that connector's state, never a thrown error, and the others still register.

export type ConnectorState =
  | { readonly id: string; readonly state: "running" }
  | { readonly id: string; readonly state: "missing"; readonly detail: string }
  | { readonly id: string; readonly state: "failed"; readonly step: string; readonly detail: string }

export type RegisterOutcome = {
  readonly connectors: readonly ConnectorState[]
  readonly skipped: readonly SkippedRecord[]
}

const firstLine = (output: string): string => output.trim().split(/\r?\n/)[0] ?? ""

async function startDarwin(host: ColdWakeHost, launch: ConnectorLaunch): Promise<ConnectorState> {
  const label = connectorLaunchdLabel(launch.id)
  const plist = plistPath(host.home, label)
  if (!writeIfChanged(plist, connectorLaunchdPlist(launch))) {
    const listed = await host.run(["launchctl", "print", `gui/${host.uid}/${label}`])
    if (listed.exitCode === 0) return { id: launch.id, state: "running" }
  }
  await host.run(["launchctl", "bootout", `gui/${host.uid}/${label}`])
  const loaded = await bootstrapJob(host, plist)
  return loaded.exitCode === 0
    ? { id: launch.id, state: "running" }
    : { id: launch.id, state: "failed", step: "bootstrap", detail: firstLine(loaded.output) }
}

async function startLinux(host: ColdWakeHost, launch: ConnectorLaunch): Promise<ConnectorState> {
  const unit = connectorSystemdUnit(launch.id)
  const changed = writeIfChanged(join(unitDir(host.home), unit), connectorSystemdUnitText(launch))
  const steps: (readonly string[])[] = [
    ...(changed ? [["daemon-reload"]] : []),
    ["enable", unit],
    [changed ? "restart" : "start", unit],
  ]
  for (const step of steps) {
    const result = await host.run(["systemctl", "--user", ...step])
    if (result.exitCode !== 0)
      return { id: launch.id, state: "failed", step: step[0] ?? "systemctl", detail: firstLine(result.output) }
  }
  return { id: launch.id, state: "running" }
}

/** Registers every record in `recordsDir`; one that fails is reported in its own row. */
export async function registerConnectors(
  host: ColdWakeHost,
  recordsDir: string,
  options: {
    readonly bun: string
    readonly env: Readonly<Record<string, string | undefined>>
    /** Linux: keep the user's manager running without a login session, when the owner allows it (`loginctl enable-linger`). */
    readonly linger?: boolean
  },
): Promise<RegisterOutcome> {
  const { records, skipped } = readConnectorRecords(recordsDir)
  const connectors: ConnectorState[] = []
  if (host.platform === "linux" && options.linger === true && records.length > 0) {
    const lingered = await host.run(["loginctl", "enable-linger"])
    if (lingered.exitCode !== 0)
      return {
        connectors: records.map((record) => ({
          id: record.id,
          state: "failed",
          step: "linger",
          detail: firstLine(lingered.output),
        })),
        skipped,
      }
  }
  for (const record of records) connectors.push(await registerOne(host, record, options))
  return { connectors, skipped }
}

async function registerOne(
  host: ColdWakeHost,
  record: ConnectorRecord,
  options: { readonly bun: string; readonly env: Readonly<Record<string, string | undefined>> },
): Promise<ConnectorState> {
  if (!existsSync(record.bundle)) return { id: record.id, state: "missing", detail: "bundle not found" }
  let launch: ConnectorLaunch
  try {
    launch = connectorLaunch(record, options)
  } catch (error) {
    return {
      id: record.id,
      state: "failed",
      step: "launch",
      detail: error instanceof Error ? error.message : "invalid",
    }
  }
  return host.platform === "darwin" ? startDarwin(host, launch) : startLinux(host, launch)
}

/** Stops one connector's unit and deletes it. Removing a unit is not a revoke: the vault's broker refuses its key. */
export async function removeConnector(host: ColdWakeHost, id: string): Promise<boolean> {
  if (host.platform === "darwin") {
    const label = connectorLaunchdLabel(id)
    await host.run(["launchctl", "bootout", `gui/${host.uid}/${label}`])
    return removeIfPresent(plistPath(host.home, label))
  }
  const unit = connectorSystemdUnit(id)
  const path = join(unitDir(host.home), unit)
  if (!existsSync(path)) return false
  await host.run(["systemctl", "--user", "disable", "--now", unit])
  const removed = removeIfPresent(path)
  await host.run(["systemctl", "--user", "daemon-reload"])
  return removed
}
