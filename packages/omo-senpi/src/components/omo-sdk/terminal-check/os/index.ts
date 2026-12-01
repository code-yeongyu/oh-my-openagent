import type { TerminalPorts } from "../ports"
import { darwinTerminalPorts } from "./darwin"
import { darwinNative } from "./darwin-native"
import { linuxTerminalPorts } from "./linux"

// The real ports for this process. Linux reads /proc and macOS reads libproc and the code signature. Windows has no
// definition of executable identity (security design, section 11), so there the check refuses with
// `platform_unsupported` before anything else is read. macOS reads them through bun:ffi, so a runtime without it (node)
// cannot read executable identity there either and refuses the same way, fail-closed, instead of throwing.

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

export async function realTerminalPorts(
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<TerminalPorts> {
  if (process.platform === "linux") return linuxTerminalPorts(env)
  if (process.platform === "darwin") {
    if (typeof Bun === "undefined") return refuseEverywhere(env)
    return darwinTerminalPorts(await darwinNative(), env, process.getuid?.() ?? -1)
  }
  return refuseEverywhere(env)
}
