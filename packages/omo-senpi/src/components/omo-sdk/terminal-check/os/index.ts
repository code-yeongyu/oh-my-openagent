import { isatty } from "node:tty"
import type { TerminalPorts } from "../ports"
import { darwinTerminalPorts } from "./darwin"
import { darwinNative } from "./darwin-native"
import { linuxTerminalPorts } from "./linux"

// The real ports for this process. Linux reads /proc and macOS reads libproc and the code signature. Windows has no
// definition of executable identity (security design, section 11), so there the check refuses with
// `platform_unsupported` before anything else is read.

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
    // Piped stdio already fails step 1. This negative check never admits a caller or substitutes for libproc.
    if (!isatty(0) || !isatty(1)) return { ...refuseEverywhere(env), identityPlatform: "darwin" }
    return darwinTerminalPorts(await darwinNative(), env, process.getuid?.() ?? -1)
  }
  return refuseEverywhere(env)
}
