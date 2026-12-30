// Faults for the models of the desktop's user: how a lease ends, what the user approves, and what the Mac backend does.
export const computerDesktopMutations = {
  "computer-lease-end": [
    [
      '  if (why === "escape" || why === "takeover") suspended = true',
      '  if (why === "takeover") suspended = true',
      "anEscapeSuspendsTheApproval",
      "closeApproval",
    ],
    [
      '    if (seen === "escape" || heard === "escape") why = "escape"',
      '    if (seen === "escape") why = "escape"',
      "anEscapeIsTheReason",
      "decideWhy",
    ],
    [
      '    if (seen === "escape" || heard === "escape") why = "escape"',
      '    if (heard === "escape") why = "escape"',
      "anEscapeIsTheReason",
      "decideWhy",
    ],
    [
      '  heard = signal\n  signal = "none"\n  phase = "disarmed"',
      '  signal = "none"\n  phase = "disarmed"',
      "anEscapeIsTheReason",
      "decideWhy",
    ],
    [
      'const cause = asked === "displayRelease" ? asked : why',
      "const cause = why",
      "theDisplayReleaseReachesTheHook",
      "tellHook",
    ],
    [
      'export function endPresence(): void {\n  if (phase !== "closed") return\n',
      'export function endPresence(): void {\n  if (phase !== "closed") return\n  releases += 1\n',
      "theSlotIsReleasedOnce",
      "endPresence",
    ],
    [
      'export function endPresence(): void {\n  if (phase !== "closed") return\n  border = "none"\n',
      'export function endPresence(): void {\n  if (phase !== "closed") return\n',
      "theSlotGoesLast",
      "releaseSlot",
    ],
    [
      'export function closeApproval(): void {\n  if (phase !== "decided") return\n',
      'export function closeApproval(): void {\n  if (phase !== "decided") return\n  slot = false\n',
      "theSlotGoesLast",
      "closeApproval",
    ],
    ["  isKeyDown = false\n  observed = front", "  observed = front", "theSlotGoesLast", "releaseSlot"],
    [
      "function take(end: End): void {\n  asked = end\n",
      "function take(end: End): void {\n  armed = false\n  asked = end\n",
      "noInputReachesTheLeasesWindow",
      "userTypes",
    ],
    [
      'export function closeApproval(): void {\n  if (phase !== "decided") return',
      'export function closeApproval(): void {\n  if (phase !== "decided" && phase !== "spaceBack") return',
      "theApprovalClosesAfterTheReturn",
      "closeApproval",
    ],
    [
      '  if (observed === "lease" && front === observed && works) bringHome()',
      '  if (observed === "lease" && works) bringHome()',
      "neverOverTheUsersSwitch",
      "giveFrontBack",
    ],
    [
      'back = front === "home" && space === "home" ? "restored" : "failed"',
      'back = front === "home" ? "restored" : "failed"',
      "aReturnIsClaimedOnlyWhenItHappened",
      "proveReturn",
    ],
    [
      'space === "home" ? "restored" : "failed"',
      'space === "home" ? "restored" : "userMovedOn"',
      "aDesktopLeftBehindIsSaid",
      "proveReturn",
    ],
    ["  if (!granted || suspended) return\n  if", "  if", "noLeaseWithoutALiveApproval", "takeLease"],
    [
      '  return seen === "none" && (border === "lost" || cancelled)',
      '  return seen === "none" && border === "lost"',
      "anEndThatIsDueIsActedOn",
      "cancel",
    ],
    ["  if (cancelled && hasEndedLease) granted = false\n", "", "aCancelUnderALeaseSpendsTheApproval", "callReturns"],
    // Route a foreground stroke through the poll that can end the lease.
    ['  else if (isForeground) send = "posting"\n', "", "noPressAfterTheGiveBack", "post"],
    [
      '  send = cancelled || interrupted ? "stopping" : "posting"',
      '  send = "posting"',
      "noUnitAfterAnEndThatStopsIt",
      "post",
    ],
    [
      '  if (phase !== "held" || seen === "none" || isSending()) return\n',
      '  if (phase !== "held" || seen === "none" || (isSending() && send !== "stopping")) return\n',
      "noReleaseIsDroppedOnTheRestoredDesktop",
      "stopSend",
    ],
  ],
  "computer-failed-return": [
    ['  if (focus !== "failed") focus = focusNow\n', "  focus = focusNow\n", "everyFailedReturnIsSaid", "answer"],
    [
      '  if (space !== "failed") space = spaceNow\n',
      '  if (space !== "failed" && focus !== "failed") space = spaceNow\n',
      "everyFailedReturnIsSaid",
      "answer",
    ],
    ["  if (!hasFailed()) forget()", "  forget()", "everyFailedReturnIsSaid", "answer"],
    [
      "export function refuse(): void {\n  if (hasExited) return\n  tell()\n  if (hasFailed()) forget()",
      "export function refuse(): void {\n  if (hasExited) return\n  tell()",
      "noFailedReturnIsSaidTwice",
      "answer",
    ],
    [
      "export function exit(): void {\n  if (hasExited || isHeld) return\n",
      "export function exit(): void {\n  if (hasExited || isHeld) return\n  forget()\n",
      "everyFailedReturnIsSaid",
      "exit",
    ],
  ],
}
