import { CredentialStoreError, type CredentialStore } from "../account-core/src/keystore"
import { RecoveryExhausted, RecoveryPending } from "../account-core/src/owned-refresh"
import { ApiRefusal } from "../account-core/src/protocol"
import { type Session, SessionEnded } from "../account-core/src/session"
import { ACCOUNT_EXIT } from "./account-show"

export interface SessionOutcomeDependencies {
  readonly store: CredentialStore
  readonly output: (line: string) => void
  readonly error: (line: string) => void
}

const reply = (dependencies: SessionOutcomeDependencies, value: unknown, code: number): number => {
  dependencies.output(JSON.stringify(value))
  return code
}

export async function signedOut(dependencies: SessionOutcomeDependencies, session: Session): Promise<number> {
  const marker = await session.signedOutMarker()
  return marker === null
    ? reply(dependencies, { signedIn: false }, ACCOUNT_EXIT.signedOut)
    : reply(dependencies, { signedIn: false, signedOut: marker }, ACCOUNT_EXIT.loggedOut)
}

/**
 * The machine-interface outcome of a verb whose access token could not be had: ended, uncertain or signed out, each
 * with its own exit code and JSON line, so the desktop and scripts read every account verb the same way.
 */
export async function sessionFailure(
  dependencies: SessionOutcomeDependencies,
  session: Session,
  error: unknown,
  fallbackMessage: string,
): Promise<number> {
  // Storage failures keep their own outcome; another native read can repeat the same timeout.
  if (error instanceof CredentialStoreError) throw error
  if (error instanceof SessionEnded || error instanceof RecoveryExhausted)
    return reply(dependencies, { ended: { code: error.code } }, ACCOUNT_EXIT.ended)
  if (error instanceof RecoveryPending)
    return reply(
      dependencies,
      { uncertain: { deadline: new Date(error.deadline).toISOString() } },
      ACCOUNT_EXIT.uncertain,
    )
  // #16992: the account must accept the current Terms; the sign-in is kept, so a retry after accepting them works.
  if (error instanceof ApiRefusal && error.code === "terms_not_accepted") {
    dependencies.error(error.message)
    return reply(dependencies, { terms: "not_accepted" }, ACCOUNT_EXIT.termsNotAccepted)
  }
  const after = await dependencies.store.read()
  dependencies.error(error instanceof Error ? error.message : fallbackMessage)
  // The refusal code tells the desktop why the sign-in ended (desktop#3522); the message never leaves stderr.
  // Any other error with the item gone means another process signed out (forget/logout) meanwhile.
  if (after === null) return signedOut(dependencies, session)
  // A stored renewal journal is not a verdict: this call may only have waited for the lock while another process is
  // still inside that renewal. Only a recovery verdict above reports `ended`; the next call that evaluates the journal
  // gives it (desktop#8613).
  if (after.refreshState === "uncertain")
    return reply(dependencies, { uncertain: pendingDeadline(after.refreshAttempt) }, ACCOUNT_EXIT.uncertain)
  return ACCOUNT_EXIT.failed
}

const pendingDeadline = (attempt: unknown): { readonly deadline?: string } => {
  const deadline =
    typeof attempt === "object" && attempt !== null && "deadline" in attempt ? attempt.deadline : undefined
  return typeof deadline === "number" && Number.isSafeInteger(deadline)
    ? { deadline: new Date(deadline).toISOString() }
    : {}
}
