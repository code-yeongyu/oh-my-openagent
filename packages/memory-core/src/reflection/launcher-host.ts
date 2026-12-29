// Whether a reflection lock's launcher ran on this machine (#11818, #11822). The one rule behind the
// stale-holder verdict, the stale-lock reaper, prelaunch reconciliation and both doctor surfaces.
//
// A reservation records a domain-separated hash of the platform hardware id (never the raw id) next to
// the hostname. Equal hashes mean this machine, whatever either hostname says, so a renamed host still
// reclaims its own dead lock; different hashes mean another machine, even under the same hostname. A
// record without a hash (written before it existed, or on a platform with no id) keeps the exact
// hostname rule. A recorded hash this machine cannot match because it has no id is unknown: never local.

import { createHash } from "node:crypto"
import { hostname as readHostname } from "node:os"

import { readHardwareId } from "../sync/item/machine-id"

export type LauncherHostOwnership = "local" | "other-host" | "machine-unknown"

export interface LauncherHostProbe {
  readonly hostname?: () => string
  /** This machine's launcher machine hash, or null when the platform has no hardware id. */
  readonly machineId?: () => Promise<string | null>
}

export function launcherMachineHash(hardwareId: string): string {
  return createHash("sha256").update(`omo-reflection-launcher-machine:${hardwareId}`).digest("hex")
}

/** Memoizes only a found id: a lookup that finds none (or times out) is retried by the next call. */
export function createLauncherMachineIdReader(readId: () => Promise<string | null>): () => Promise<string | null> {
  let found: string | undefined
  return async () => {
    if (found !== undefined) return found
    const id = await readId()
    if (id === null) return null
    found = launcherMachineHash(id)
    return found
  }
}

let processReader: (() => Promise<string | null>) | undefined

export function currentLauncherMachineId(): Promise<string | null> {
  processReader ??= createLauncherMachineIdReader(() => readHardwareId())
  return processReader()
}

/** The machine id is read only when the record carries one, so legacy records cost no lookup. */
export async function launcherHostOwnership(
  record: { readonly hostname: string; readonly machineId: unknown },
  probe: LauncherHostProbe,
): Promise<LauncherHostOwnership> {
  if (typeof record.machineId !== "string")
    return record.hostname === (probe.hostname ?? readHostname)() ? "local" : "other-host"
  const current = await (probe.machineId ?? currentLauncherMachineId)()
  if (current === null) return "machine-unknown"
  return current === record.machineId ? "local" : "other-host"
}
