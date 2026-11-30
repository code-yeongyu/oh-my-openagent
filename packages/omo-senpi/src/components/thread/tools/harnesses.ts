import type { HarnessCapabilities, HarnessesResult } from "../contracts/harnesses"
import { createLocalSessionHost } from "../control/local-session-host"
import type { ThreadHost } from "./ports"

declare const OMO_SENPI_PACKAGE_VERSION: string

export const OMO_HARNESS_ID = "omo"

// Each value is what omo's thread tools do today: steer through the gateway's `steer`/`auto` lanes, resume by opening an
// existing thread, every FAP preset and reasoning level thread_create takes, skills handed over in the new session's
// own registry. `models` stays `free` and `structured_output` absent until omo answers `models` and takes `json_schema`.
const OMO_CAPABILITIES: Omit<HarnessCapabilities, "fork"> = {
  steer: true,
  resume: true,
  usage: "none",
  presets: ["full-access", "auto", "accept-edits", "read-only"],
  reasoning: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
  handover: "native",
  models: "free",
  placement: "local",
}

/**
 * FAP `harnesses` on this device: omo is the one harness. `fork` is the engine's `open_session_fork` capability, the
 * same check thread_create makes before a `fork_from`, so the row never offers a fork the create would refuse.
 */
export async function omoHarnesses(
  host: ThreadHost,
  env: Readonly<Record<string, string | undefined>>,
): Promise<HarnessesResult> {
  const fork = await createLocalSessionHost(host, []).forks()
  const binary = env["OMO_BIN"]?.trim()
  return {
    kind: "ok",
    device: "local",
    harnesses: [
      {
        id: OMO_HARNESS_ID,
        label: "omo",
        origin: "builtin",
        capabilities: { ...OMO_CAPABILITIES, fork },
        binary: binary === undefined || binary === "" ? null : binary,
        version: typeof OMO_SENPI_PACKAGE_VERSION === "undefined" ? null : OMO_SENPI_PACKAGE_VERSION,
        available: true,
        route: "local",
      },
    ],
    rejected: [],
  }
}
