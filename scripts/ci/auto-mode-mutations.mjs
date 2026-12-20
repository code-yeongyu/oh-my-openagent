export const autoModeMutations = [
  ['  else if (warm === "pending") spawn = "joining"\n', "", "noSecondAsk", "admit"],
  [' || spawn === "probing"', "", "noSecondAsk", "prewarm"],
  ["    session = answer\n", '    session = "in-process"\n', "retainsWarmAnswer", "warmResult"],
  ["if (admitted) probe()", 'if (admitted) spawn = "admitting"', "noReadmission", "warmResult"],
  ['else spawn = "admitting"', "else probe()", "admissionBeforeProbe", "warmResult"],
  ['child = "process"', 'child = "in-process"', "refusalRoutesToHost", "admit"],
  ['warm = "failed"', 'warm = "failed"\n    session = "in-process"', "onlyAnswersSettle", "warmResult"],
  ['? "in-process" : answer', '? "process" : answer', "ensureFailureFallsBack", "result"],
  ["child = session", 'child = "process"', "stableDecision", "warmResult"],
  [
    'if (spawn !== "probing") return',
    'if (spawn !== "probing" || warm === "failed") return',
    "resolves",
    "admit",
    "liveness-violation",
  ],
]
