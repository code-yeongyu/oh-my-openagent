// Faults for the models of the computer session: the app handle, the engine transport and the observation context.
export const computerSessionMutations = {
  "computer-app-handle": [
    ["  if (!held[handle]) return\n", "  if (!known[handle]) return\n", "noHandleIsUsedAfterItsTurn", "useHandle"],
    [
      "if (cancelled[id] || askedIn[id] !== turn) {",
      "if (askedIn[id] !== turn) {",
      "aCancelledCallDeliversNothing",
      "deliver",
    ],
    [
      '  if (phase[id] !== "reserved") return\n  reserved = before[id]\n',
      '  if (phase[id] !== "reserved") return\n',
      "onlyADeliveredCallKeepsAReservation",
      "observeFails",
    ],
    [
      "  else reserved = before[id]\n",
      "  else reserved = false\n",
      "anUndeliveredCallEndsNoOtherReservation",
      "giveBack",
    ],
    [
      "  if (id === 1 && isHolding(2)) before[2] = before[1]\n  else reserved = before[id]\n",
      "  reserved = before[id]\n",
      "anUndeliveredCallEndsNoOtherReservation",
      "giveBack",
    ],
    [
      "  if (!(isHolding(other) && handleOf[other] === handle)) forget(handle)\n",
      "",
      "onlyADeliveredCallKeepsAHandle",
      "giveBack",
    ],
    [
      "if (!(isHolding(other) && handleOf[other] === handle)) forget(handle)",
      "forget(handle)",
      "aHandleTheCallerHasIsKnownToTheEngine",
      "giveBack",
    ],
  ],
  "computer-app-handle-use": [
    ["opening = consent ? 2 : 0", "opening = 2", "nothingOpensWithoutConsentAtTheLastCheck", "open"],
    [
      '  if (input !== 1) return\n  if (!fits()) {\n    handle = "refused"\n    input = 0\n    return\n  }\n',
      "  if (input !== 1) return\n",
      "noInputGoesOutOnAHandleChangedBeforeTheLastCheck",
      "send",
    ],
    [
      "app === boundApp && revision === boundRevision",
      "app === boundApp",
      "noInputGoesOutOnAHandleChangedBeforeTheLastCheck",
      "send",
    ],
    [
      "app === boundApp && revision === boundRevision",
      "revision === boundRevision",
      "noInputGoesOutOnAHandleChangedBeforeTheLastCheck",
      "send",
    ],
  ],
  "computer-engine-transport": [
    [
      '  if (first === "queued") send(1)\n  else if (second === "queued") send(2)\n',
      '  if (second === "queued") send(2)\n  else if (first === "queued") send(1)\n',
      "requestsKeepTheirOrder",
      "earlierCallReplies",
    ],
    ['first = cancelledFirst ? "cancelled" : "result"', 'first = "result"', "cancelledCallNeverCompletes", "reply"],
    [
      '  cancelledFirst = true\n  if (first === "queued") first = "unsent"\n',
      "  cancelledFirst = true\n",
      "cancelledQueuedCallIsNeverSent",
      "earlierCallReplies",
    ],
    [
      'second = cancelledSecond ? "cancelled" : "uncertain"',
      'second = cancelledSecond ? "cancelled" : "unsent"',
      "unsentMeansTheEngineNeverSawIt",
      "exit",
    ],
    ["    auditSecond = id\n", "    auditSecond = 1\n", "resultCarriesItsOwnAuditId", "reply"],
    ["  active = 0\n  rejectQueue()\n", "  active = 0\n", "exitSettlesEveryCall", "exit"],
    ["if (!closeRequested || running) return", "if (!closeRequested) return", "closeLeavesNoOrphan", "closeResolves"],
  ],
  "computer-observation-context": [
    [
      "  base = { ...NO_READS }\n  ref = { ...NO_READS }\n  untold = false\n",
      "  untold = false\n",
      "theSdkNeverClaimsMoreThanTheCallerHas",
      "tellTheSdk",
    ],
    [
      '  if (against !== "none" && !base[against]) {\n    phase = "again"\n    return\n  }\n',
      "",
      "everyDiffHasItsBaseline",
      "handOver",
    ],
    ['asked !== "none" && order[asked] === order[reading]', 'asked !== "none"', "noDiffSpansAReorder", "decide"],
    ['marked = later !== "nothing"', "marked = false", "aReadOfALaterScreenSaysSo", "readAgain"],
    ["  if (!ref[read]) return\n", "", "noStaleRefIsSent", "useRef"],
  ],
  "computer-verified-cell": [
    [
      "  if (sent || next === 5 || engineLatch || hostLatch) return\n",
      "  if (sent || next === 5 || engineLatch) return\n",
      "nothingIsSentAfterAnUnprovenStep",
      "sendStep",
    ],
    [
      "  unproven = true\n  engineLatch = true\n  hostLatch = false\n  advance()\n",
      "  unproven = true\n  advance()\n",
      "nothingIsSentAfterAnUnprovenStep",
      "sendStep",
    ],
    [
      "  unknown = true\n  unproven = true\n  engineLatch = true\n",
      "  unknown = true\n  unproven = true\n",
      "nothingIsSentAfterAnUnprovenStep",
      "sendStep",
    ],
    [
      "  engineLatch = false\n  hostLatch = true\n  advance()\n",
      "  engineLatch = false\n  advance()\n",
      "nothingIsSentAfterAnUnprovenStep",
      "sendStep",
    ],
    [
      "The next one knows nothing; the host still knows that the last one had stopped the cell. */\nexport function engineReplaced(): void {\n  if (sent) return\n  if (engineLatch) hostLatch = true\n",
      "The next one knows nothing; the host still knows that the last one had stopped the cell. */\nexport function engineReplaced(): void {\n  if (sent) return\n",
      "nothingIsSentAfterAnUnprovenStep",
      "sendStep",
    ],
    [
      "export function readNotDelivered(): void {\n  if (sent) return\n  if (engineLatch) hostLatch = true\n",
      "export function readNotDelivered(): void {\n  if (sent) return\n",
      "nothingIsSentAfterAnUnprovenStep",
      "sendStep",
    ],
    [
      "  engineLatch = false\n  hostLatch = true\n  advance()\n",
      "  engineLatch = false\n  hostLatch = true\n  sent = false\n",
      "anUnknownStepIsNeverSentTwice",
      "sendStep",
    ],
  ],
}
