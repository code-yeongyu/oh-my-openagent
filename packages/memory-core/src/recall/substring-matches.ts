// The substring scorer over a whole corpus: one pass that scores every query, whether a note's text is in the
// heap or in the on-disk store. UTF-8 finds exactly what UTF-16 finds for well-formed text, so stored notes are
// searched as bytes and only the offset of a hit is converted back.

import { type NormalizedQuery, type ParsedQuery, normalizeQuery, scoreNormalizedQuery } from "../search"
import { normalizedHaystack } from "./haystack"
import { RecallNote, type StoredNoteText, type StoredTextSource } from "./note"
import type { RecallDocument } from "./provider"

export interface SubstringMatch {
  readonly document: RecallDocument
  /** The score of each query, in query order; `null` for a query the note does not match. */
  readonly scores: readonly (number | null)[]
}

/** The documents at least one query matches, in corpus order. */
export function substringMatches(
  documents: readonly RecallDocument[],
  queries: readonly ParsedQuery[],
): SubstringMatch[] {
  const normalized = queries.map(normalizeQuery)
  const matches = new Map<RecallDocument, SubstringMatch>()
  const record = (document: RecallDocument, scores: readonly (number | null)[]): void => {
    if (scores.some((score) => score !== null)) matches.set(document, { document, scores })
  }
  const stored = new Map<StoredTextSource, Map<StoredNoteText, RecallDocument>>()
  for (const document of documents) {
    const text = document instanceof RecallNote ? document.stored : undefined
    if (text !== undefined) {
      const texts = stored.get(text.source) ?? new Map<StoredNoteText, RecallDocument>()
      stored.set(text.source, texts.set(text, document))
      continue
    }
    const haystack = normalizedHaystack(document)
    record(document, haystack === "" ? [] : scoreAll(normalized, (needle) => haystack.indexOf(needle)))
  }
  const needles = new Map<string, Buffer>()
  for (const [source, texts] of stored) {
    source.scan([...texts.keys()], (text, haystack, singleByte) => {
      const document = texts.get(text)
      if (document === undefined || haystack.length === 0) return
      record(
        document,
        scoreAll(normalized, (needle) => indexInUtf8(haystack, singleByte, needle, needles)),
      )
    })
  }
  return documents.flatMap((document) => matches.get(document) ?? [])
}

function scoreAll(queries: readonly NormalizedQuery[], indexOf: (needle: string) => number): (number | null)[] {
  return queries.map((query) => scoreNormalizedQuery(query, indexOf))
}

function indexInUtf8(haystack: Buffer, singleByte: boolean, needle: string, needles: Map<string, Buffer>): number {
  // A lone surrogate has no UTF-8 form: encoded, it would match a replacement character instead.
  if (!needle.isWellFormed()) return haystack.toString("utf8").indexOf(needle)
  let bytes = needles.get(needle)
  if (bytes === undefined) {
    bytes = Buffer.from(needle, "utf8")
    needles.set(needle, bytes)
  }
  const index = haystack.indexOf(bytes)
  return index <= 0 || singleByte ? index : utf16Length(haystack, index)
}

/** UTF-16 units of the first `end` bytes, without decoding them: a decoded prefix per hit was most of a search's garbage. */
function utf16Length(utf8: Buffer, end: number): number {
  let units = 0
  for (let at = 0; at < end; at += 1) {
    const byte = utf8[at] ?? 0
    if ((byte & 0xc0) !== 0x80) units += byte >= 0xf0 ? 2 : 1
  }
  return units
}
