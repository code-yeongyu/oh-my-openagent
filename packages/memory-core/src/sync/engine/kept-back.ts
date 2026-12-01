// Files sync keeps back because their name can never be an item (#15912): a symlink, a name the key grammar refuses
// (one a Windows peer cannot hold, among others), or two files whose names normalize to one key. They never leave this
// device, so the engine records them for its status, which names them until they are renamed or removed; the log line
// stays the byte length and the rule (item-keys.ts). The rule sentences and recorded shapes live in kept-back-copy.ts.

import { type KeptBackFile, type KeptBackFiles, keptBackReason } from "./kept-back-copy"
import { nameKeys } from "./name-list"
import type { ItemPaths, WorkingTree } from "./working-tree"

/** The working files the capture keeps back, by path. */
export const keptBackFiles = (
  tree: Pick<WorkingTree, "symlinks">,
  paths: Pick<ItemPaths, "problems">,
): KeptBackFile[] =>
  [...tree.symlinks.map((path) => ({ path, rule: "symlink" as const })), ...paths.problems].sort((a, b) =>
    a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
  )

/**
 * The state change a cycle that kept `files` back records: nothing when it is the same set as before (an idle cycle
 * writes no state for it, #12393), else the new set with the time the first one began, or null once none is left.
 */
export function keptBackChange(
  previous: KeptBackFiles | null,
  files: readonly KeptBackFile[],
  now: number,
): { readonly keptBack?: KeptBackFiles | null } {
  if (files.length === 0) return previous === null ? {} : { keptBack: null }
  if (previous !== null && JSON.stringify(previous.files) === JSON.stringify(files)) return {}
  return { keptBack: { files, since: previous?.since ?? now } }
}

/** What makes two kept-back states the same one for an announcement: the files and their rules. */
export const keptBackKey = (kept: KeptBackFiles | null): string | null =>
  kept === null ? null : `kept_back\n${JSON.stringify(kept.files)}`

/** The reason and action a person reads for the files sync keeps back. */
export function describeKeptBack(files: readonly KeptBackFile[]): { readonly reason: string; readonly action: string } {
  const names = nameKeys(files.map((file) => file.path))
  const [only] = files.length === 1 ? files : []
  return {
    reason:
      only !== undefined
        ? `One memory file is not synced because its name cannot be held on every device: ${names} (${keptBackReason(only.rule)}). Every other memory keeps syncing.`
        : `${files.length} memory files are not synced because their names cannot be held on every device: ${names}. Every other memory keeps syncing.`,
    action: `Rename ${files.length === 1 ? "it" : "each one"}, or replace a link with the file itself; ${files.length === 1 ? "it syncs" : "each syncs"} on its own once its name is allowed.`,
  }
}
