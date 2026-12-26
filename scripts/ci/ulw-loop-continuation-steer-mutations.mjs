export const continuationSteerMutations = [
  ["if (capturedEpoch === epoch) pending = true", "pending = true", "noStaleContinuation", "settle"],
  [
    "if (capturedEpoch === epoch) pending = true",
    "capturedEpoch = epoch\n  pending = true",
    "inputCancelsPending",
    "settle",
  ],
  ["  capturedEpoch = epoch\n", "  capturedEpoch = epoch + 1\n", "epochIsMonotonic", "startAgentEnd"],
]
