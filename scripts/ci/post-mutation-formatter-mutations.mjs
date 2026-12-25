export const postMutationFormatterMutations = [
  [
    "if (generation === formatterGeneration) {",
    "if (generation >= formatterGeneration) {",
    "newerEditNeverErased",
    "rollbackIfCurrentGenerationMatches",
  ],
  ["    content = before\n", "", "rollbackOnlyOwnsGeneration", "rollbackIfCurrentGenerationMatches"],
  [
    '  precheckCalls = 0\n  phase = "preserved"',
    '  precheckCalls++\n  phase = "preserved"',
    "noFormatterSkipsPrecheck",
    "noFormatterMutation",
  ],
  [
    'if (phase !== "corrupted" && phase !== "edited") return',
    'if (phase !== "corrupted") return',
    "settles",
    "editBWritesV2",
    "liveness-violation",
  ],
]
