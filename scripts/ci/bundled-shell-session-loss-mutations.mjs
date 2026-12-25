export const sessionLossMutations = [
  // The engine trusts what the launcher saw at the start.
  ["  const seen = file\n", "  const seen = foundAtStart\n", "lossIsNamedNotSilent", "runCommand"],
  ["  else if (!restored) {", "  else if (!reported) {", "fileIsPutBackOnce", "judge"],
  // Recorded before it is printed: a kill in between hides the notice for good.
  [
    "  if (reported) repeated = true\n  printed = true\n",
    "  reported = true\n",
    "recordedNoticeWasPrinted",
    "printNotice",
  ],
  ['phase = reported ? "ready" : "print"', 'phase = "print"', "recordedNoticeIsNotRepeated", "printNotice"],
]
