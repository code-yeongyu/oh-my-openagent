import { acknowledgePhraseVoid, type PhraseVoidNotice } from "../memory-core/src/sync/account/phrase-notice.ts"
import type { SyncContext } from "./sync-context"
import type { PhraseTerminal } from "./sync-phrase-tty"

const PHRASE_VOID = "The recovery phrase you saw was not saved to your account. Do not keep it."

/**
 * Delivers a void notice (A1.1-M4) on the phrase terminal, never through the caller: it is acknowledged only after the
 * person presses Enter there. Returns whether it was acknowledged; no terminal, or a cancel, acknowledges nothing.
 */
export async function voidNoticeAcknowledged(
  open: () => PhraseTerminal | null,
  context: SyncContext,
  notice: PhraseVoidNotice,
): Promise<boolean> {
  const terminal = open()
  if (terminal === null) return false
  try {
    // Enable only ever yields a genesis notice and the CLI has no rotate verb (contract 11.5), so one wording serves.
    terminal.write(`${PHRASE_VOID}\r\nPress Enter once you have read this.\r\n`)
    if ((await terminal.readLine(false)) === null) return false
  } finally {
    terminal.close()
  }
  await acknowledgePhraseVoid({ ...context, purpose: notice.purpose })
  return true
}
