import { existsSync } from "node:fs"
import { join } from "node:path"

import { type ColdWakeHost, removeIfPresent, writeIfChanged } from "../cold-wake/host.ts"
import { unitDir } from "../cold-wake/linux.ts"
import { type ConnectorLaunch, connectorSystemdUnit, connectorSystemdUnitText } from "./launch.ts"
import { observeStartup, type Probe } from "./startup.ts"
import { type ConnectorState, failedAt, firstLine, type RemoveOutcome, step } from "./state.ts"

const DOWN = new Set(["inactive", "failed"])

const systemctl = (host: ColdWakeHost, name: string, args: readonly string[]) =>
  step(name, () => host.run(["systemctl", "--user", ...args]))

async function probe(host: ColdWakeHost, unit: string): Promise<Probe> {
  const props = ["ActiveState", "SubState", "MainPID", "ExecMainStatus", "Result"].flatMap((name) => ["-p", name])
  const shown = await systemctl(host, "start", ["show", unit, ...props])
  const value = new Map(
    shown.output.split(/\r?\n/).map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
  )
  const pid = value.get("MainPID") ?? "0"
  return {
    running:
      shown.exitCode === 0 &&
      value.get("ActiveState") === "active" &&
      value.get("SubState") === "running" &&
      pid !== "0",
    pid,
    detail: `${value.get("ActiveState") ?? "unknown"}/${value.get("SubState") ?? "unknown"}, exit status ${value.get("ExecMainStatus") ?? "?"} (${value.get("Result") ?? "?"})`,
  }
}

async function lastWords(host: ColdWakeHost, unit: string): Promise<string> {
  const log = await step("start", () =>
    host.run(["journalctl", "--user", "-u", unit, "-n", "1", "-o", "cat", "--no-pager"]),
  )
  return log.exitCode === 0 ? firstLine(log.output) : ""
}

export async function startSystemd(host: ColdWakeHost, launch: ConnectorLaunch): Promise<ConnectorState> {
  const unit = connectorSystemdUnit(launch.id)
  const changed = await step("write", () =>
    writeIfChanged(join(unitDir(host.home), unit), connectorSystemdUnitText(launch)),
  )
  const steps: (readonly string[])[] = [
    ...(changed ? [["daemon-reload"]] : []),
    ["enable", unit],
    [changed ? "restart" : "start", unit],
  ]
  for (const args of steps) {
    const name = args[0] ?? "systemctl"
    const result = await systemctl(host, name, args)
    if (result.exitCode !== 0) failedAt(name, firstLine(result.output))
  }
  return observeStartup(
    host,
    launch.id,
    () => probe(host, unit),
    () => lastWords(host, unit),
  )
}

/** Stops the unit and deletes it only once the manager says it is down. */
export async function stopSystemd(host: ColdWakeHost, id: string): Promise<RemoveOutcome> {
  const unit = connectorSystemdUnit(id)
  const path = join(unitDir(host.home), unit)
  const present = existsSync(path)
  const stopped = present ? await systemctl(host, "stop", ["disable", "--now", unit]) : undefined
  const state = await systemctl(host, "stop", ["is-active", unit])
  // Down only on the manager's own answer: is-active exits 3 with inactive or failed. A refused or unreachable query
  // (a bus error, an operation not permitted) says nothing about the process, so nothing is deleted.
  if (state.exitCode !== 3 || !DOWN.has(firstLine(state.output)))
    failedAt("stop", firstLine(stopped?.output ?? "") || `${unit}: ${firstLine(state.output) || "state unknown"}`)
  if (!present) return { state: "absent" }
  await step("remove", () => removeIfPresent(path))
  await systemctl(host, "remove", ["daemon-reload"])
  return { state: "removed" }
}
