// Recorded style (sync-design §2 "Line endings", #15913). Content identity is canonical: LF line
// breaks and no byte-order mark, so every hash, dedup, conflict and new-version decision sees the
// same content whatever editor wrote the file. The stored body keeps the line bytes it was written
// with (as every engine before this rule stored it), and new lines take the stored body's own
// ending, so an upgrade never rewrites a body and an older device keeps seeing the endings it wrote. Beside it, the item records the style its last
// content version was written in, in the root map `style` ({ eol, bom }, last writer wins), and
// every device renders the whole file in that style. The register is written only in the commit of
// a capture that writes content, so a style-only change never creates a version. An item without
// a readable record renders as before (canonical LF, or the disk file's own style).

import type { LoroDoc } from "../../crdt/loro-runtime"

import { withoutBom } from "./frontmatter"
import { cidRoot } from "./state"

export const STYLE_NAME = "style"

export interface FileStyle {
  readonly eol: "lf" | "crlf"
  readonly bom: boolean
}

/** `text` as content: no leading byte-order mark and every CRLF line break as LF. */
export function canonicalText(text: string): string {
  return withoutBom(text).replaceAll("\r\n", "\n")
}

/**
 * The file's dominant line break (lead r6): the majority of its line breaks, ties to the first
 * break. A carriage return is part of a line break only directly before a line feed.
 */
export function dominantEol(text: string): "\n" | "\r\n" {
  const crlf = text.split("\r\n").length - 1
  const lf = text.split("\n").length - 1 - crlf
  if (crlf !== lf) return crlf > lf ? "\r\n" : "\n"
  const nl = text.indexOf("\n")
  return nl > 0 && text[nl - 1] === "\r" ? "\r\n" : "\n"
}

/**
 * `canonicalBody` (LF) written in the line ending the stored body already uses (its dominant one),
 * or in `writer`'s when the stored body has no line break yet. Unchanged lines then compare equal to
 * their stored bytes, so a capture touches only the lines whose content changed.
 */
export function inStoredEndings(stored: string, canonicalBody: string, writer: FileStyle["eol"]): string {
  const eol = stored.includes("\n") ? dominantEol(stored) : writer === "crlf" ? "\r\n" : "\n"
  return eol === "\n" ? canonicalBody : canonicalBody.replaceAll("\n", "\r\n")
}

export function styleOf(text: string): FileStyle {
  return { eol: dominantEol(withoutBom(text)) === "\r\n" ? "crlf" : "lf", bom: text.startsWith("\ufeff") }
}

/** The whole of `text` in `style`: every line break as the recorded ending, a BOM exactly when recorded. */
export function applyStyle(text: string, style: FileStyle): string {
  const lf = canonicalText(text)
  return `${style.bom ? "\ufeff" : ""}${style.eol === "crlf" ? lf.replaceAll("\n", "\r\n") : lf}`
}

/** The recorded style, or null when the item has none or this device cannot read it (rule 4). */
export function readStyle(doc: LoroDoc): FileStyle | null {
  if (!doc.hasContainer(cidRoot(STYLE_NAME, "Map"))) return null
  const map = doc.getMap(STYLE_NAME)
  const eol = map.get("eol")
  const bom = map.get("bom")
  if ((eol !== "lf" && eol !== "crlf") || typeof bom !== "boolean") return null
  return { eol, bom }
}

/**
 * Records `style` in the capture's own pending commit, only when that commit writes content
 * (rule 2): a capture whose canonical content equals the item's records nothing, so a Windows
 * and a Mac device cannot ping-pong the line endings of an unchanged file.
 */
export function recordStyle(target: LoroDoc, style: FileStyle): void {
  if (target.getPendingTxnLength() === 0) return
  const current = readStyle(target)
  if (current !== null && current.eol === style.eol && current.bom === style.bom) return
  const map = target.getMap(STYLE_NAME)
  map.set("eol", style.eol)
  map.set("bom", style.bom)
}
