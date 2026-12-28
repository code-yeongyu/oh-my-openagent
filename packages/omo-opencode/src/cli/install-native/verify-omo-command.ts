import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { omoHomeDir } from "@oh-my-opencode/utils/home-directory"
import { samePath } from "./legacy-omo-bin"
import type { OmoBinEnvironment } from "./legacy-omo-bin"

export interface OmoVersionProbeResult {
  readonly exitCode: number
  readonly stdout: string
}

export type OmoVersionProbe = (command: string, args: readonly string[]) => Promise<OmoVersionProbeResult>

export type OmoCommandVerification =
  | {
      readonly ok: true
      /** The installed `omo` that was verified. */
      readonly binPath: string
      readonly notes: readonly string[]
    }
  | { readonly ok: false; readonly warnings: readonly string[] }

/** Where the install script's latest run put `omo`, from the receipt it writes (docs/reference/omo-install-contract.md).
 * The script knows no OMO_HOME, so neither does this lookup. */
function installedOmo(homeDir: string): string | null {
  try {
    const receipt: unknown = JSON.parse(readFileSync(join(omoHomeDir({}, homeDir), "install.json"), "utf8"))
    const { schema, binPath } = Object.fromEntries(Object.entries(Object(receipt)))
    return schema === 1 && typeof binPath === "string" ? binPath : null
  } catch {
    // Missing or unreadable: the caller tells the user to check by hand.
    return null
  }
}

/** Asks the omo that was just installed for its version. PATH is not asked: this process still has the old one. */
export async function verifyOmoCommand(options: {
  readonly environment: OmoBinEnvironment
  readonly homeDir: string
  readonly probeVersion: OmoVersionProbe
}): Promise<OmoCommandVerification> {
  const binPath = installedOmo(options.homeDir)
  if (binPath === null) {
    return {
      ok: false,
      warnings: ["Could not find the omo that was installed. Open a new terminal and run omo --version to check."],
    }
  }
  const probe = await options.probeVersion(binPath, ["--version"])
  const printed = probe.stdout.trim().split("\n")[0] ?? ""
  if (probe.exitCode !== 0 || !printed.startsWith("omo ")) {
    return {
      ok: false,
      warnings: [`${binPath} --version did not answer (exit ${probe.exitCode}): ${printed || "no output"}`],
    }
  }
  const notes = [`${binPath} is ${printed}`]
  const { isWindows, pathDirectories } = options.environment
  if (!pathDirectories.some((directory) => samePath(directory, dirname(binPath), isWindows)))
    notes.push("Open a new terminal to use omo there.")
  return { ok: true, binPath, notes }
}
