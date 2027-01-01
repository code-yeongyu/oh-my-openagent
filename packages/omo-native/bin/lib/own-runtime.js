import { fileURLToPath } from "node:url"

const file = (name) => fileURLToPath(new URL(name, import.meta.url))

/**
 * Bun options for starting one of omo's own scripts in the user's folder: Bun then reads no runtime configuration
 * (bunfig.toml, .env, tsconfig.json) from there. Node reads none and refuses the options.
 * @param {boolean} [bun] whether the script runs under Bun
 * @returns {string[]}
 */
export function ownRuntimeArgs(bun = process.versions.bun !== undefined) {
  if (!bun) return []
  return [
    `--config=${file("./own-runtime.toml")}`,
    "--no-env-file",
    `--tsconfig-override=${file("./own-runtime.json")}`,
  ]
}
