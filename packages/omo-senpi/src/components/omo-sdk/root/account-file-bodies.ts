import { type CustodyLog, type CustodyPrincipal, custodyLog } from "@oh-my-opencode/account-core/calls/custody-log"
import { accountHome } from "@oh-my-opencode/account-core/credential-lock"
import { assertedExpectation, BEHAVIOUR_CHANGES, type Expectation } from "../contract/behaviour-changes"

// What the root reaches through the account runtime file besides the call bodies (design amendment 36): the custody log
// of this user's account home, and B4's behaviour-change decision for a replace from a session. Both stay out of the
// root's own file, which keeps only their declarations.

/** This root's custody log in the account home, for `principal`. */
export const openCustodyLog = (principal: CustodyPrincipal): CustodyLog =>
  custodyLog({ home: accountHome(), principal })

/**
 * B4 (security design 10): replace from a session is refused once the change's evidence exists; until then today's
 * behaviour holds. The behaviour-change table decides, so the root and its scenario never disagree.
 */
export function replaceFromSessionExpectation(): Expectation {
  const b4 = BEHAVIOUR_CHANGES.find((change) => change.id === "B4")
  if (b4 === undefined) throw new Error("the behaviour-change table has no B4")
  return assertedExpectation(b4)
}
