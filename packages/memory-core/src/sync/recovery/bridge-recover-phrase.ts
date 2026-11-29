import { b64urlDecode } from "../crypto/vendor/sync-format/jcs.ts"
import { disposeRecoveryKeys, publicKeyText, type RecoveryKeyPairs } from "./derive.ts"
import { derivePhraseKeys, parseRecoveryPhrase, type PhraseParseFailure, type TypedPhrase } from "./phrase.ts"
import type { PhraseRecoveryHint } from "./phrase-hints.ts"
import type { RecoverBeginResult } from "./ports.ts"
import type { RecoveryHandles } from "./recovery-handles.ts"

/**
 * How many valid phrases that match no enrolled phrase key one recovery begin accepts before it refuses (#15573).
 * Typos and other parse failures do not count: they are asked again as before.
 */
export const UNENROLLED_PHRASE_ATTEMPTS = 3

/** A valid phrase that derived to no served hint; `attemptsLeft` more such entries are accepted before the refusal. */
export type UnenrolledPhrase = { readonly ok: false; readonly reason: "unenrolled"; readonly attemptsLeft: number }

/** Where a person types an existing recovery phrase; a bad entry is reported back and asked again. */
export interface PhraseEntrySurface {
  /** Null means cancelled. `retry` names why the previous entry was refused (a position, never a word). */
  enter(retry: PhraseParseFailure | UnenrolledPhrase | null): Promise<TypedPhrase | null>
}

export type PhraseRecoverBeginRequest = {
  readonly account: string
  readonly hints: ReadonlyArray<PhraseRecoveryHint>
}

/**
 * Phrase recovery begin (contract 6): the typed phrase is parsed (checksum before any derivation), then derived
 * against each served phrase hint; only the hint whose derived PUBLIC keys match is held, behind the same
 * one-shot handle as a passkey. Finish, the anchored walk and `provenRecoveryMaterial` then run unchanged. A
 * valid phrase that matches no hint is asked again (#15573), up to UNENROLLED_PHRASE_ATTEMPTS phrases, then it is
 * `history-incomplete` (F14). The re-ask stays on this device: the hints were read once before this begin and no
 * handle exists until a match, so an attempt sends nothing and holds nothing. Every other derived key is overwritten.
 */
export const recoverBeginWithPhraseInBridge = async (
  surface: PhraseEntrySurface,
  handles: RecoveryHandles,
  request: PhraseRecoverBeginRequest,
  onUnmatchedKeys?: (keys: RecoveryKeyPairs) => void,
): Promise<RecoverBeginResult> => {
  handles.disposeAll()
  if (request.hints.length === 0) return { ok: false, reason: "not-enrolled" }
  let retry: PhraseParseFailure | UnenrolledPhrase | null = null
  let unenrolled = 0
  for (;;) {
    const typed = await surface.enter(retry)
    if (typed === null) return { ok: false, reason: "cancelled" }
    const parsed = parseRecoveryPhrase(typed)
    if (!parsed.ok) {
      retry = parsed
      continue
    }
    const phrase = parsed.phrase
    try {
      for (const hint of request.hints) {
        const keys: RecoveryKeyPairs = await derivePhraseKeys(
          phrase,
          request.account,
          b64urlDecode(hint.enrollmentNonce),
        )
        const publicKeys = publicKeyText(keys)
        if (
          publicKeys.sealing_public_key !== hint.sealing_public_key ||
          publicKeys.signing_public_key !== hint.signing_public_key
        ) {
          onUnmatchedKeys?.(keys)
          disposeRecoveryKeys(keys)
          continue
        }
        const handle = handles.hold({ account: request.account, credentialId: hint.credentialId, ...publicKeys, keys })
        return { ok: true, handle, credentialId: hint.credentialId, ...publicKeys }
      }
      unenrolled += 1
      if (unenrolled >= UNENROLLED_PHRASE_ATTEMPTS) return { ok: false, reason: "history-incomplete" }
      retry = { ok: false, reason: "unenrolled", attemptsLeft: UNENROLLED_PHRASE_ATTEMPTS - unenrolled }
    } finally {
      phrase.dispose()
    }
  }
}
