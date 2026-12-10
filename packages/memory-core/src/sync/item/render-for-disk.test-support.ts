// Shared helpers for the renderForDisk r6 tests: one item edited on a second device and synced back.

import { parse } from "yaml"

import type { LoroDoc } from "../../crdt/loro-runtime"
import { itemFrontier, renderItem } from "./index"
import { applyStyle, styleOf as recordedStyleOf } from "./style"
import { captureInto, newDoc } from "./test-support"

export function headerOf(text: string): unknown {
  return parse(text.split("---\n")[1] ?? "")
}

export function styleOf(text: string): "crlf" | "lf" | "mixed" {
  const crlf = (text.match(/\r\n/g) ?? []).length
  const lf = (text.match(/\n/g) ?? []).length - crlf
  return crlf > 0 && lf > 0 ? "mixed" : crlf > 0 ? "crlf" : "lf"
}

// The second device holds the file in its recorded style (#15913), so its user edits it in that style:
// the style capture records for `disk` (its dominant ending, its BOM).
function inStyleOf(disk: string, text: string): string {
  return applyStyle(text, recordedStyleOf(disk))
}

export async function syncedEdit(disk: string, edit: (rendered: string) => string): Promise<LoroDoc> {
  const a = await newDoc("1")
  captureInto(a, "", [], disk)
  const b = await newDoc("2")
  b.import(a.export({ mode: "update" }))
  captureInto(b, renderItem(b) ?? "", itemFrontier(b), inStyleOf(disk, edit(renderItem(b) ?? "")))
  a.import(b.export({ mode: "update" }))
  b.free()
  return a
}
