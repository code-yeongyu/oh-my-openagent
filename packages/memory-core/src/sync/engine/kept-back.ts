// Files sync keeps back because their name can never be an item (#15912): a symlink, a name the key grammar refuses
// (one a Windows peer cannot hold, among others), or two files whose names normalize to one key. They never leave this
// device, so the engine records them for its status, which names them until they are renamed or removed; the log line
// stays the byte length and the rule (item-keys.ts). One detector serves the capture and the read-only `omo sync status`.

import type { SyncKeyProblem } from "../item/key"
import { nameKeys } from "./name-list"
import { diskLister, type ItemPaths, itemPaths, scanWorkingTree, type WorkingTree } from "./working-tree"

export type KeptBackRule = SyncKeyProblem | "symlink" | "ambiguous-normalization"

/** A working file sync keeps back: its repo-relative path as on disk, and the rule its name breaks. */
export interface KeptBackFile {
  readonly path: string
  readonly rule: KeptBackRule
}

/** The files the last cycle kept back, and the time of the cycle that first kept any back. */
export interface KeptBackFiles {
  readonly files: readonly KeptBackFile[]
  readonly since: number
}

/** The working files the capture keeps back, by path. */
export const keptBackFiles = (
  tree: Pick<WorkingTree, "symlinks">,
  paths: Pick<ItemPaths, "problems">,
): KeptBackFile[] =>
  [...tree.symlinks.map((path) => ({ path, rule: "symlink" as const })), ...paths.problems].sort((a, b) =>
    a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
  )

/** What the capture would keep back in the working tree at `root`, read without writing anything. */
export async function keptBackOnDisk(root: string): Promise<KeptBackFile[]> {
  const tree = await scanWorkingTree(diskLister(root))
  return keptBackFiles(tree, itemPaths(tree.files))
}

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

const RULE_REASON: Readonly<Record<KeptBackRule, string>> = {
  empty: "its name is empty",
  "too-long": "its path is longer than 4096 bytes",
  backslash: "its name contains a backslash, which Windows reads as a folder separator",
  "forbidden-code-point": "its name contains an invisible or control character",
  "not-nfc": "its name is not in the standard Unicode form",
  absolute: "its path is absolute",
  "drive-prefix": "its name starts with a drive letter",
  "bad-segment": "its path has an empty, '.' or '..' part",
  "repository-metadata": "its name is reserved for git's own data",
  "segment-too-long": "a part of its path is longer than 255 bytes",
  "reserved-character": 'its name contains a character Windows does not allow (< > : " | ? *)',
  "trailing-dot-or-space": "its name ends with a dot or a space, which Windows drops",
  "reserved-device-name": "its name is a device name Windows reserves (such as CON, PRN, AUX, NUL, COM1 or LPT1)",
  "git-executable": "its name is a git program name Windows could run (such as git.exe)",
  symlink: "it is a symbolic link, and sync never follows one",
  "ambiguous-normalization": "another file here has the same name written in a different Unicode form",
}

/** Why sync keeps a file back, as one clause a person reads (a closed mapping: no engine text reaches it). */
export const keptBackReason = (rule: KeptBackRule): string => RULE_REASON[rule]

/** The reason and action a person reads for the files sync keeps back. */
export function describeKeptBack(files: readonly KeptBackFile[]): { readonly reason: string; readonly action: string } {
  const names = nameKeys(files.map((file) => file.path))
  return {
    reason:
      files.length === 1
        ? `One memory file is not synced because its name cannot be held on every device: ${names} (${keptBackReason(files[0]!.rule)}). Every other memory keeps syncing.`
        : `${files.length} memory files are not synced because their names cannot be held on every device: ${names}. Every other memory keeps syncing.`,
    action: `Rename ${files.length === 1 ? "it" : "each one"}, or replace a link with the file itself; ${files.length === 1 ? "it syncs" : "each syncs"} on its own once its name is allowed.`,
  }
}
