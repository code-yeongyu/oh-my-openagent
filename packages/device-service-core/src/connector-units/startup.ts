import type { ColdWakeHost } from "../cold-wake/host.ts"
import { type ConnectorState, failedAt } from "./state.ts"

// omo#16610 acceptance 2: a manager's "started" only says the job is loaded. A connector is running when its process is
// up, and still the same process, after a settle wait twice over; a bundle bun cannot read, or one that exits at once,
// is by then in its restart wait or stopped, and is reported with what the manager says about its exit.

const SETTLE_MS = 2_000

export type Probe = { readonly running: boolean; readonly pid: string; readonly detail: string }

export async function observeStartup(
  host: ColdWakeHost,
  id: string,
  probe: () => Promise<Probe>,
  lastWords: () => Promise<string>,
): Promise<ConnectorState> {
  await host.pause(SETTLE_MS)
  const first = await probe()
  const second = first.running ? (await host.pause(SETTLE_MS), await probe()) : first
  if (second.running && second.pid === first.pid) return { id, state: "running" }
  const said = await lastWords()
  return failedAt("start", said === "" ? second.detail : `${second.detail}: ${said}`)
}
