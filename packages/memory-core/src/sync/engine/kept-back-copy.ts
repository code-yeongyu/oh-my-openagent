// What a person reads about the files sync keeps back (#15912): the rule each file breaks, as a closed mapping to one
// clause (no engine text reaches it), and the shapes the engine records. Type- and string-only, so a surface that only
// shows kept-back files (the SDK's sync.status, the CLI) imports this without the working-tree detector (kept-back.ts).

import type { SyncKeyProblem } from "../item/key"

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

/** Whether `rule` is one this build can name (a state file a newer engine wrote may carry one it cannot). */
export const isKeptBackRule = (rule: unknown): rule is KeptBackRule =>
  typeof rule === "string" && Object.hasOwn(RULE_REASON, rule)
