// One recalled note whose text can leave the heap. A repository of thousands of notes held every body, and
// a normalized copy of every body, for the life of each process: 160 MB of notes cost each session over 1 GB
// (#17746). A note starts with its body in the heap; once the text store (text-store.ts) has it on disk the note
// drops both strings and reads them back when a search asks. The object stays the same across that move,
// because the BM25 terms are cached per document object.

import { normalizeText } from "../search"
import type { RecallDocument } from "./provider"

/** A note's text in the on-disk store. Reads are synchronous, because ranking is. */
export interface StoredNoteText {
  /** SHA-1 of the text the note's BM25 terms are made from. */
  readonly textKey: string
  /** The note's body; throws `RecallTextLostError` when the file no longer holds it. */
  body(): string
  /** `normalizeText` of the description and the body. */
  haystack(): string
  readonly source: StoredTextSource
}

/** Several notes' normalized text read in file order, so a search over the corpus is a few large reads. */
export interface StoredTextSource {
  /**
   * Calls `visit` for each text that is not empty with a search over its haystack, which answers like
   * `String.prototype.indexOf`. The search is valid only during the call.
   */
  scan(
    texts: readonly StoredNoteText[],
    visit: (text: StoredNoteText, indexOf: (needle: string) => number) => void,
  ): void
}

export class RecallNote implements RecallDocument {
  private text: { readonly body: string; haystack?: string } | StoredNoteText

  constructor(
    readonly path: string,
    readonly description: string,
    text: string | StoredNoteText,
  ) {
    this.text = typeof text === "string" ? { body: text } : text
  }

  get body(): string {
    return "source" in this.text ? this.text.body() : this.text.body
  }

  get textKey(): string | undefined {
    return this.stored?.textKey
  }

  /** Where the text is on disk; `undefined` while the heap holds it. */
  get stored(): StoredNoteText | undefined {
    return "source" in this.text ? this.text : undefined
  }

  /** UTF-16 units of text this note keeps in the heap. */
  get heldUnits(): number {
    return "source" in this.text ? 0 : this.text.body.length + (this.text.haystack?.length ?? 0)
  }

  haystack(): string {
    if ("source" in this.text) return this.text.haystack()
    this.text.haystack ??= normalizeText(`${this.description}\n${this.text.body}`)
    return this.text.haystack
  }

  /** Replaces where the text is read from. The caller vouches that it is the same text. */
  moveTo(text: string | StoredNoteText): void {
    this.text = typeof text === "string" ? { body: text } : text
  }
}

/**
 * The same string in memory of its own. A slice keeps the whole string it was cut from alive, so a term or a
 * description kept for the life of the process kept its entire note. Not for text with lone surrogates.
 */
export function ownedString(text: string): string {
  return Buffer.from(text, "utf8").toString("utf8")
}

/** Runs `work` once more when the text it read went away: the corpus load inside it then reads the notes from git. */
export async function retryLostRecallText<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work()
  } catch (error) {
    if (!isRecallTextLost(error)) throw error
    return await work()
  }
}

/** The error of a stored text whose file is gone or changed. Matched by name: the store loads in its own bundle. */
export function isRecallTextLost(error: unknown): boolean {
  return error instanceof Error && error.name === "RecallTextLostError"
}
