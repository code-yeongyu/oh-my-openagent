// The substring scorer over a whole corpus: one pass that scores every query, whether a note's text is in the
// heap or in the on-disk store.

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
  const stored = new Map<StoredTextSource, Map<StoredNoteText, RecallDocument[]>>()
  for (const document of documents) {
    const text = document instanceof RecallNote ? document.stored : undefined
    if (text !== undefined) {
      const texts = stored.get(text.source) ?? new Map<StoredNoteText, RecallDocument[]>()
      // Notes with the same content are one blob and share one stored text.
      stored.set(text.source, texts.set(text, [...(texts.get(text) ?? []), document]))
      continue
    }
    const haystack = normalizedHaystack(document)
    record(document, haystack === "" ? [] : scoreAll(normalized, (needle) => haystack.indexOf(needle)))
  }
  for (const [source, texts] of stored) {
    source.scan([...texts.keys()], (text, indexOf) => {
      const scores = scoreAll(normalized, indexOf)
      for (const document of texts.get(text) ?? []) record(document, scores)
    })
  }
  return documents.flatMap((document) => matches.get(document) ?? [])
}

function scoreAll(queries: readonly NormalizedQuery[], indexOf: (needle: string) => number): (number | null)[] {
  return queries.map((query) => scoreNormalizedQuery(query, indexOf))
}
