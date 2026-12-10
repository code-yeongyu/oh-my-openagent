// A device on a build before #15913, for the upgrade and mixed-version tests. Honest stand-in, not a
// copy of every path: its capture is dev f1876075a8's captureItem on the current frontier (splitItem of
// the raw file, keys through clearKey/applyKey, the body written through updateBodyText exactly as the
// file holds it: no canonicalization and no style record), and its write is dev's renderForDisk for
// files without comments or custom quoting (the only kind these tests use): a file whose typed model and
// raw body equal the item's (frontmatter compared as dev's field map, a set as a set) is kept byte-for-byte; otherwise the canonical frontmatter is written in the
// disk file's dominant ending with its BOM, followed by the body as stored. It never reads `style`.

import type { LoroDoc } from "../../crdt/loro-runtime"

import type { FmValue } from "./frontmatter"
import { splitHeader, splitItem, withoutBom } from "./frontmatter"
import { analyzeHistory } from "./history"
import { applyKey, clearKey } from "./key-writers"
import { updateBodyText } from "./line-update"
import { renderItem } from "./render"
import { dominantEol } from "./style"

const NONE: ReadonlySet<string> = new Set()

/** Captures `workingText` onto `doc` the way the older engine did and imports it; null when nothing changed. */
export function legacyCapture(doc: LoroDoc, workingText: string): Uint8Array | null {
  const target = doc.fork()
  try {
    target.setPeerId(doc.peerId)
    target.setRecordTimestamp(false)
    const parsed = splitItem(workingText)
    const history = analyzeHistory(target)
    const wanted = new Map((parsed.fm ?? []).map((entry) => [entry.key, entry.value]))
    for (const key of history.keys.keys()) {
      const value = wanted.get(key)
      if (value === undefined || value.kind === "remove") clearKey(target, key, NONE)
    }
    for (const { key, value } of parsed.fm ?? [])
      if (value.kind !== "remove") applyKey(target, key, value, history, NONE)
    const body = target.hasContainer("cid:root-body:Text") ? target.getText("body").toString() : ""
    if (body !== parsed.body) updateBodyText(target.getText("body"), parsed.body)
    target.commit()
    const from = doc.oplogVersion()
    if (target.oplogVersion().compare(from) === 0) return null
    const update = target.export({ mode: "update", from })
    doc.import(update)
    return update
  } finally {
    target.free()
  }
}

/** What the older engine writes for `doc` over `disk` (null: no file yet). */
export function legacyWrite(doc: LoroDoc, disk: string | null): string {
  const canonical = renderItem(doc) ?? ""
  if (disk === null) return canonical
  if (sameRawModel(canonical, disk)) return disk
  const bare = withoutBom(disk)
  const bom = disk.slice(0, disk.length - bare.length)
  const eol = dominantEol(bare)
  const parts = splitHeader(canonical)
  if (parts === null || eol === "\n") return `${bom}${canonical}`
  return `${bom}---${eol}${parts.header.replaceAll("\n", eol)}${eol}---${eol}${parts.body}`
}

// dev's modelOf/sameModel: the raw body (no canonicalization), the frontmatter as a key -> value map.
function sameRawModel(a: string, b: string): boolean {
  const pa = splitItem(a)
  const pb = splitItem(b)
  const fa = fieldMap(pa.fm)
  const fb = fieldMap(pb.fm)
  return pa.body === pb.body && fa.size === fb.size && [...fa].every(([key, value]) => fb.get(key) === value)
}

function fieldMap(entries: ReturnType<typeof splitItem>["fm"]): Map<string, string> {
  return new Map((entries ?? []).map(({ key, value }) => [key, fieldKey(value)]))
}

function fieldKey(value: FmValue): string {
  return value.kind === "set" ? JSON.stringify(["set", [...value.elements].sort()]) : JSON.stringify(value)
}
