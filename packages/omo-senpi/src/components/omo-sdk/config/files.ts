import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs"

/**
 * The file-system port of the config core (first-party design amendment 15, slice C1b): every read of an omo config
 * file, an engine settings file or a session record goes through it, so the parity fakes observe each one. It is the
 * omo-config-core loader's read file system, with the two stat answers the engine and session lookups need.
 */
export type ConfigFiles = {
  readonly existsSync: (path: string) => boolean
  readonly readFileSync: (path: string, encoding: "utf-8") => string
  readonly lstatSync: (path: string) => {
    readonly isSymbolicLink: () => boolean
    readonly isDirectory: () => boolean
    readonly isFile: () => boolean
  }
  readonly realpathSync: (path: string) => string
}

export const NODE_CONFIG_FILES: ConfigFiles = { existsSync, readFileSync, lstatSync, realpathSync }
