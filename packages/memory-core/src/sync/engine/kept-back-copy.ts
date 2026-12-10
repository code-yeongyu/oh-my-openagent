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
const isKeptBackRule = (rule: unknown): rule is KeptBackRule =>
  typeof rule === "string" && Object.hasOwn(RULE_REASON, rule)

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const isKeptBackFile = (file: unknown): file is KeptBackFile =>
  isRecord(file) && typeof file["path"] === "string" && file["path"] !== "" && isKeptBackRule(file["rule"])

/**
 * A recorded kept-back value read back from a state file: the files, null when the record says none are kept back, or
 * "invalid" when it is not a record this build wrote or can name (no finite `since`, an empty or malformed file list,
 * a rule from a newer build). The engine writes null, never an empty list, so an empty list is never read as clean.
 */
export function parseKeptBack(value: unknown): KeptBackFiles | null | "invalid" {
  if (value === null) return null
  if (!isRecord(value)) return "invalid"
  const { files, since } = value
  if (typeof since !== "number" || !Number.isFinite(since)) return "invalid"
  if (!Array.isArray(files) || files.length === 0 || !files.every(isKeptBackFile)) return "invalid"
  return { files: files.map(({ path, rule }) => ({ path, rule })), since }
}

// Control, format (bidi overrides, zero-width), line and paragraph separators, and the backslash that introduces an escape.
const UNPRINTABLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\\]/gu

/**
 * A kept-back path as a terminal or notice may show it: every character that could move the cursor, reorder or hide
 * text becomes a visible `\u{...}` escape (a backslash doubles), so a name the key grammar refused for an invisible or
 * control character is named, never interpreted.
 */
export const printablePath = (path: string): string =>
  path.replace(UNPRINTABLE, (char) => (char === "\\" ? "\\\\" : `\\u{${(char.codePointAt(0) ?? 0).toString(16)}}`))
