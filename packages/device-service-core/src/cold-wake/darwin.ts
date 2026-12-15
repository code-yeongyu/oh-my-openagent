import { existsSync } from "node:fs"
import { join } from "node:path"

import { type ColdWakeHost, type ColdWakeOutcome, failed, removeIfPresent, writeIfChanged } from "./host.ts"
import { drainPinnedHost } from "./pinned-host.ts"
import { SERVICE_TABLE_ENV, type TableEdit, withColdWake, withoutColdWake } from "./service-table.ts"
import { launchdSessionHostPlist, type SessionHostLaunch } from "./session-host-unit.ts"

// macOS: the session host is a LaunchAgent in the user's GUI domain, and the table lives in the device service's own
// plist (launchd has no drop-ins). The device service's installer rewrites that plist on every install and update and
// drops the table, so every bootstrap checks it and writes it back (the installer carrying it forward is tracked with
// the device service). plutil edits the plist in place and keeps it XML, which the installer reads as text. Every label is
// the host's instance's (omo#16914).

const TABLE_KEY = `EnvironmentVariables.${SERVICE_TABLE_ENV}`
const BOOTSTRAP_ATTEMPTS = 5
const BOOTSTRAP_RETRY_MS = 1_000
const UNLOAD_POLLS = 100
const UNLOAD_POLL_MS = 100
// OmO Desktop started its reinstall 0.24 s and 0.8 s after omo's bootout in omo#14069, and its installer rewrites the
// plist before it loads the job: a reinstall after omo's own bootstrap shows in the plist within this window.
const SETTLE_POLLS = 30
const SETTLE_POLL_MS = 100

export const plistPath = (home: string, label: string): string =>
  join(home, "Library", "LaunchAgents", `${label}.plist`)

type JobState = { readonly loaded: false } | { readonly loaded: true; readonly pid: string | undefined }

/** `launchctl print` exits 0 for a loaded job and shows "pid = <n>" while it runs a process. */
async function jobState(host: ColdWakeHost, job: string): Promise<JobState> {
  const print = await host.run(["launchctl", "print", job])
  if (print.exitCode !== 0) return { loaded: false }
  return { loaded: true, pid: /^\s*pid = (\d+)\s*$/m.exec(print.output)?.[1] }
}

/**
 * `launchctl bootstrap` right after a bootout can fail while launchd still tears the job down: retried, as the installer
 * does. With `job`, a refusal while that job is loaded ends the attempts: launchd refuses every bootstrap of a loaded
 * job, so another writer loaded it.
 */
export async function bootstrapJob(host: ColdWakeHost, plist: string, job?: string) {
  let result = await host.run(["launchctl", "bootstrap", `gui/${host.uid}`, plist])
  for (let attempt = 1; attempt < BOOTSTRAP_ATTEMPTS && result.exitCode !== 0; attempt++) {
    if (job !== undefined && (await jobState(host, job)).loaded) break
    await host.pause(BOOTSTRAP_RETRY_MS)
    result = await host.run(["launchctl", "bootstrap", `gui/${host.uid}`, plist])
  }
  return result
}

/** Who loaded the job again after a restart: omo's own bootstrap, another writer, or nobody (with launchd's reason). */
type Restart = { readonly by: "omo" | "another" } | { readonly by: "nobody"; readonly output: string }

/**
 * Boots `job` out, waits until launchd has unloaded it (bootout returns before the job is gone, and a bootstrap before
 * then fails with "5: Input/output error"), and bootstraps `plist`. A job that shows another process than before the
 * bootout, or that is loaded when launchd refuses the bootstrap, was loaded by another writer (omo#14069).
 */
async function restartJob(host: ColdWakeHost, job: string, plist: string): Promise<Restart> {
  const before = await jobState(host, job)
  if (before.loaded) {
    const bootout = await host.run(["launchctl", "bootout", job])
    for (let poll = 0; ; poll++) {
      const now = await jobState(host, job)
      if (!now.loaded) break
      if (now.pid !== undefined && now.pid !== before.pid) return { by: "another" }
      if (poll === UNLOAD_POLLS)
        return { by: "nobody", output: bootout.output.trim() || `${job} is still loaded after launchctl bootout` }
      await host.pause(UNLOAD_POLL_MS)
    }
  }
  const loaded = await bootstrapJob(host, plist, job)
  if (loaded.exitCode === 0) return { by: "omo" }
  return (await jobState(host, job)).loaded ? { by: "another" } : { by: "nobody", output: loaded.output }
}

// `raw` prints the value and a newline, and exits non-zero when there is no value at the key path.
async function readTable(host: ColdWakeHost, plist: string): Promise<string | undefined> {
  const read = await host.run(["plutil", "-extract", TABLE_KEY, "raw", "-o", "-", plist])
  return read.exitCode === 0 ? read.output.replace(/\n$/, "") : undefined
}

type Edit = (raw: string | undefined) => TableEdit

/**
 * Whether the plist's table still has omo's change: the same edit leaves it unchanged. Another writer can re-emit the
 * table (key order, whitespace, its own sibling entries) and keep omo's entry, so the bytes are never compared.
 */
async function tableKept(host: ColdWakeHost, plist: string, edit: Edit): Promise<boolean> {
  return edit(await readTable(host, plist)).kind === "unchanged"
}

/** Whether the table keeps omo's change once the restart settles: a reinstall can follow omo's own bootstrap. */
async function tableSettles(host: ColdWakeHost, plist: string, edit: Edit): Promise<boolean> {
  for (let poll = 0; poll < SETTLE_POLLS; poll++) {
    await host.pause(SETTLE_POLL_MS)
    if (!(await tableKept(host, plist, edit))) return false
  }
  return true
}

async function writeTable(host: ColdWakeHost, plist: string, value: string | undefined) {
  if (value === undefined) return host.run(["plutil", "-remove", TABLE_KEY, plist])
  const environment = await host.run(["plutil", "-extract", "EnvironmentVariables", "xml1", "-o", "-", plist])
  if (environment.exitCode !== 0) {
    const inserted = await host.run(["plutil", "-insert", "EnvironmentVariables", "-dictionary", plist])
    if (inserted.exitCode !== 0) return inserted
  }
  return host.run(["plutil", "-replace", TABLE_KEY, "-string", value, plist])
}

async function applyTable(host: ColdWakeHost, edit: Edit, done: "installed" | "removed"): Promise<ColdWakeOutcome> {
  const plist = plistPath(host.home, host.units.relaydLaunchdLabel)
  if (!existsSync(plist)) return { kind: "service_not_installed" }
  const change = edit(await readTable(host, plist))
  if (change.kind === "invalid") return { kind: "table_invalid", reason: change.reason }
  if (change.kind === "unchanged") return { kind: done, serviceRestarted: false }
  const written = await writeTable(host, plist, change.value)
  if (written.exitCode !== 0) return failed("table_write", written.output)
  // launchd keeps the environment it loaded: only a bootout and a fresh bootstrap start the job with the new table.
  const restart = await restartJob(host, `gui/${host.uid}/${host.units.relaydLaunchdLabel}`, plist)
  if (restart.by === "nobody") return failed("service_restart", restart.output)
  // omo#14069: OmO Desktop reinstalls the device service when it stops, and that installer rewrites this plist from its
  // own environment before it loads the job, before or after omo's bootstrap. The job carries the table only if the
  // plist still does; a reinstall that dropped it is reported, never a launchd error or a false success.
  const kept = restart.by === "omo" ? await tableSettles(host, plist, edit) : await tableKept(host, plist, edit)
  return kept ? { kind: done, serviceRestarted: true } : { kind: "service_replaced" }
}

export async function installDarwin(host: ColdWakeHost, launch: SessionHostLaunch): Promise<ColdWakeOutcome> {
  const label = host.units.sessionHostLaunchdLabel
  const plist = plistPath(host.home, label)
  const job = `gui/${host.uid}/${label}`
  const changed = writeIfChanged(plist, launchdSessionHostPlist(launch, label))
  // A bootout fails when the job is not loaded, which is the state it is meant to reach.
  if (changed) await host.run(["launchctl", "bootout", job])
  if (changed || (await host.run(["launchctl", "print", job])).exitCode !== 0) {
    // A job someone disabled refuses a bootstrap; RunAtLoad starts it once it is loaded.
    await host.run(["launchctl", "enable", job])
    const loaded = await bootstrapJob(host, plist)
    if (loaded.exitCode !== 0) return failed("unit_load", loaded.output)
  } else {
    // Loaded and unchanged: run its ensure again (it reuses a running host), as Linux starts its oneshot unit.
    const kicked = await host.run(["launchctl", "kickstart", job])
    if (kicked.exitCode !== 0) return failed("unit_start", kicked.output)
  }
  return applyTable(host, (raw) => withColdWake(raw, "darwin", host.units), "installed")
}

// The bootout leaves the host the job started (AbandonProcessGroup), so the pinned one is drained next. Only when a
// LaunchAgent was there: with none, no host is ours to end. The plist goes only after the drain, so a failed drain is
// tried again by the next uninstall.
export async function uninstallDarwin(host: ColdWakeHost, launch: SessionHostLaunch): Promise<ColdWakeOutcome> {
  const plist = plistPath(host.home, host.units.sessionHostLaunchdLabel)
  if (existsSync(plist)) {
    await host.run(["launchctl", "bootout", `gui/${host.uid}/${host.units.sessionHostLaunchdLabel}`])
    const drainFailure = await drainPinnedHost(host, launch)
    if (drainFailure !== undefined) return drainFailure
    removeIfPresent(plist)
  }
  return applyTable(host, withoutColdWake, "removed")
}
