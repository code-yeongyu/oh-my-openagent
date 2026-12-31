export const nativeEntryMutations = [
  [
    "  route = command\n",
    "  route = command\n  cleanupAttempted = true\n",
    "invalidHomeStopsBeforeCleanup",
    "selectHome",
  ],
  ["  cleanupAttempted = true\n", "", "cleanupBeforeHelpOrRuntime", "checkHelp"],
  ['stage = route === "help" ? "answered" : "runtime"', 'stage = "runtime"', "noRuntimeForHelp", "checkHelp"],
  ["  local = true\n", "", "noEarlyCommandLoads", "runtimeSelected"],
  ["    attach = true\n    launcher = true\n", "    attach = true\n", "attachNeedsTui", "importsSettled"],
  [
    'else if (route === "setup") setup = true',
    'else if (route === "setup") launcher = true',
    "launcherOnlyForConsumers",
    "runtimeSelected",
  ],
  [
    'else if (route === "setup") setup = true',
    'else if (route === "setup") setup = false',
    "setupNeedsImporter",
    "importsSettled",
  ],
  [
    'else if (route === "launch") launcher = true',
    'else if (route === "launch") setup = true',
    "noOtherCommand",
    "runtimeSelected",
  ],
  [
    'else if (route === "launch") launcher = true',
    'else if (route === "launch") launcher = false',
    "launchNeedsLauncher",
    "importsSettled",
  ],
  ["  if (ok) dispatched = route\n", "  dispatched = route\n", "dispatchNeedsOwner", "importsSettled"],
  [
    '  if (stage !== "loading") return\n',
    '  if (stage !== "loading" || attach) return\n',
    "settled",
    "importsSettled",
    "liveness-violation",
  ],
]
