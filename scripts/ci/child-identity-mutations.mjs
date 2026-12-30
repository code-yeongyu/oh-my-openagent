export const childIdentityMutations = [
  [
    '  if (stampBoot !== "none" && stampBoot !== boot) return "ended"',
    '  if (stampBoot !== "none" && stampBoot !== stampBoot) return "ended"',
    "bootMismatchNeverSignalled",
    "stop",
  ],
  ['  if (p === "ours") {', '  if (p === "ours" || p === "unreadable") {', "onlyOursSignalled", "stop"],
  ['  if (p === "legacy") {', '  if (p === "legacy" && slot === "none") {', "legacyRecordSignalled", "stop"],
  [
    '    phase = "stopping"\n    active = action',
    '    phase = "stopping"\n    outcome = "ended"\n    active = action',
    "noPrematureEndedOutcome",
    "stop",
  ],
  [
    '  if (groupRoot === "foreign" && groupCaptured !== groupActual) return',
    '  if (groupRoot === "foreign" && groupCaptured === groupActual) return',
    "noForeignGroupSignal",
    "stopGroup",
  ],
]
