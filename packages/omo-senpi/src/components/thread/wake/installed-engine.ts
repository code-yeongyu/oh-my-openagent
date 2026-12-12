import { execFile } from "node:child_process"
import { stat } from "node:fs/promises"
import { isAbsolute } from "node:path"

import { INSTALLED_LAUNCHER_ENV } from "./installed-launcher-env"

const VERSION_TIMEOUT_MS = 10_000
// `omo --version` names its engine as `(engine: senpi <version>[; scheme ...])`; a dev build prints no such line.
const ENGINE_NAMED = /\(engine: senpi ([^\s;)]+)/

/** The engine an installed omo names in its `--version` answer, or undefined when it names none. */
export function installedEngineFromVersionText(text: string): string | undefined {
  return ENGINE_NAMED.exec(text)?.[1]
}

type InstalledEngineDeps = {
  /** An identity of the file at `launcher` that changes when `omo update` replaces it; undefined when it is gone. */
  readonly identity: (launcher: string) => Promise<string | undefined>
  readonly run: (launcher: string) => Promise<string>
}

const DEFAULT_DEPS: InstalledEngineDeps = {
  identity: async (launcher) => {
    try {
      const file = await stat(launcher)
      return `${file.dev}:${file.ino}:${file.size}:${file.mtimeMs}`
    } catch {
      return undefined
    }
  },
  run: (launcher) =>
    new Promise((resolve, reject) => {
      execFile(
        launcher,
        ["--version"],
        { timeout: VERSION_TIMEOUT_MS, windowsHide: true, encoding: "utf8" },
        (error, stdout) => (error === null ? resolve(stdout) : reject(error)),
      )
    }),
}

/**
 * #15901: the engine version installed on this device, read from the installed omo launcher (#15673's
 * `OMO_INSTALLED_LAUNCHER`, the file `omo update` replaces). The launcher answers `--version` from its own data, and is
 * asked once per installed file: a replaced file is asked again. No launcher, one that is gone or fails, or an answer
 * naming no engine is an unknown version, which claims nothing.
 */
export function createInstalledEngineReader(deps: InstalledEngineDeps = DEFAULT_DEPS) {
  const answers = new Map<string, { readonly identity: string; readonly engine: Promise<string | undefined> }>()
  return async (env: Readonly<Record<string, string | undefined>>): Promise<string | undefined> => {
    const launcher = env[INSTALLED_LAUNCHER_ENV]
    if (launcher === undefined || !isAbsolute(launcher)) return undefined
    const identity = await deps.identity(launcher)
    if (identity === undefined) return undefined
    const known = answers.get(launcher)
    if (known?.identity === identity) return known.engine
    const engine = deps.run(launcher).then(installedEngineFromVersionText, () => undefined)
    answers.set(launcher, { identity, engine })
    return engine
  }
}

export const readInstalledEngineVersion = createInstalledEngineReader()
