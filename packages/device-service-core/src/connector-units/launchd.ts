import { existsSync } from "node:fs"

import { bootstrapJob, plistPath } from "../cold-wake/darwin.ts"
import { type ColdWakeHost, removeIfPresent, writeIfChanged } from "../cold-wake/host.ts"
import { type ConnectorLaunch, connectorLaunchdLabel, connectorLaunchdPlist } from "./launch.ts"
import { observeStartup, type Probe } from "./startup.ts"
import { type ConnectorState, failedAt, firstLine, type RemoveOutcome, step } from "./state.ts"

const launchctl = (host: ColdWakeHost, name: string, args: readonly string[]) =>
  step(name, () => host.run(["launchctl", ...args]))

const NOT_FOUND = 113

const target = (host: ColdWakeHost, label: string): string => `gui/${host.uid}/${label}`

async function probe(host: ColdWakeHost, label: string): Promise<Probe> {
  const listed = await launchctl(host, "start", ["print", target(host, label)])
  if (listed.exitCode !== 0) return { running: false, pid: "", detail: "not loaded" }
  const field = (name: string) => new RegExp(`^\\s*${name} = (.+)$`, "m").exec(listed.output)?.[1]?.trim()
  const state = field("state") ?? "unknown"
  const pid = field("pid") ?? ""
  return {
    running: state === "running" && pid !== "",
    pid,
    detail: `${state}, last exit code ${field("last exit code") ?? "?"}`,
  }
}

export async function startLaunchd(host: ColdWakeHost, launch: ConnectorLaunch): Promise<ConnectorState> {
  const label = connectorLaunchdLabel(launch.id)
  const plist = plistPath(host.home, label)
  const changed = await step("write", () => writeIfChanged(plist, connectorLaunchdPlist(launch)))
  const loaded = changed ? { running: false } : await probe(host, label)
  if (!loaded.running) {
    await launchctl(host, "bootstrap", ["bootout", target(host, label)])
    const booted = await step("bootstrap", () => bootstrapJob(host, plist))
    if (booted.exitCode !== 0) failedAt("bootstrap", firstLine(booted.output))
  }
  return observeStartup(
    host,
    launch.id,
    () => probe(host, label),
    async () => "",
  )
}

/** Boots the job out and deletes its plist only once launchd no longer has it. */
export async function stopLaunchd(host: ColdWakeHost, id: string): Promise<RemoveOutcome> {
  const label = connectorLaunchdLabel(id)
  const plist = plistPath(host.home, label)
  const present = existsSync(plist)
  const out = await launchctl(host, "stop", ["bootout", target(host, label)])
  const listed = await launchctl(host, "stop", ["print", target(host, label)])
  // Booted out only on launchd's own answer: print exits 113, "Could not find service". Any other failure of the query
  // says nothing about the job, so nothing is deleted.
  if (listed.exitCode !== NOT_FOUND)
    failedAt("stop", firstLine(out.output) || firstLine(listed.output) || `${label} is still loaded`)
  if (!present) return { state: "absent" }
  await step("remove", () => removeIfPresent(plist))
  return { state: "removed" }
}
