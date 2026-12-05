import { join } from "node:path"

import { checkImports, type GuardFindings } from "./remote-import-guard-check"
import { createResolver } from "./remote-import-guard-resolve"
import { REMOTE_IMPORT_RULES } from "./remote-import-guard-rules"
import { scanRepository } from "./remote-import-guard-scan"

export const REPO_ROOT = join(import.meta.dir, "..")
export const repoFacts = scanRepository(REPO_ROOT)

export const findings = (root: string): GuardFindings =>
  checkImports(scanRepository(root), createResolver(root), REMOTE_IMPORT_RULES)

export const asRecord = (map: ReadonlyMap<string, readonly string[]>): Record<string, readonly string[]> =>
  Object.fromEntries(map)

export const usesOf = (offenders: Readonly<Record<string, { readonly uses: readonly string[] }>>) =>
  Object.fromEntries(Object.entries(offenders).map(([file, offender]) => [file, offender.uses.toSorted()]))
