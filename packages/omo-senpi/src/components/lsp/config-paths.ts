import { existsSync } from "node:fs"
import { join } from "node:path"

import { omoHomeDir } from "@oh-my-opencode/utils/home-directory"

// senpi's brand-dir migration moves `~/.pi/*` and a project's `.pi/*` into `.omo/` (#8370), so the
// branded directory is read first and `.pi` stays a read-only fallback for trees not yet migrated.
const CONFIG_DIRS = [".omo", ".pi"] as const
const LSP_CONFIG_FILE = "lsp-client.json"
const INSTALL_DECISIONS_FILE = "lsp-install-decisions.json"

type Exists = (path: string) => boolean

export function projectLspConfigPaths(cwd: string): string[] {
  return CONFIG_DIRS.map((dir) => join(cwd, dir, LSP_CONFIG_FILE))
}

export function userLspConfigPath(home: string, exists: Exists = existsSync): string {
  return firstExistingOrBranded(home, LSP_CONFIG_FILE, exists)
}

export function lspInstallDecisionsPath(home: string, exists: Exists = existsSync): string {
  return firstExistingOrBranded(home, INSTALL_DECISIONS_FILE, exists)
}

// A user file: the omo home (OMO_HOME relocates it, #17049) first, then the home's read-only `.pi` fallback.
function firstExistingOrBranded(home: string, file: string, exists: Exists): string {
  const branded = join(omoHomeDir(process.env, home), file)
  const fallback = join(home, ".pi", file)
  return exists(branded) || !exists(fallback) ? branded : fallback
}
