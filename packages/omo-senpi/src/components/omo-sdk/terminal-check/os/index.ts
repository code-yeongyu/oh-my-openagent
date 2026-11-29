import type { TerminalPorts } from "../ports"
import { linuxTerminalPorts } from "./linux"

// The real ports for this process. Linux reads /proc. macOS has no reader for code-signing identity or for the holders
// of a terminal's master side at this revision, and Windows has no definition of executable identity, so on both the
// check refuses with `platform_unsupported` before anything else is read.

const refuseEverywhere = (env: Readonly<Record<string, string | undefined>>): TerminalPorts => ({
  identityPlatform: null,
  env,
  uid: -1,
  caller: { pid: process.pid, pgid: -1 },
  controllingTerminal: async () => null,
  stdioOnTerminal: async () => false,
  walk: async () => "unreadable",
  holders: async () => "unreadable",
  userManagerPid: async () => null,
})

export function realTerminalPorts(env: Readonly<Record<string, string | undefined>> = process.env): TerminalPorts {
  return process.platform === "linux" ? linuxTerminalPorts(env) : refuseEverywhere(env)
}
