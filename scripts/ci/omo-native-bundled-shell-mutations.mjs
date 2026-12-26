export const bundledShellMutations = [
  // In place, as before #17738: another start's marker vouches for the file that this one has just cut short.
  [
    '  mainMarker = "none"\n  phase[id] = "placeMain"',
    '  mainMarker = "none"\n  mainFile = "short"\n  phase[id] = "placeMain"',
    "mainMarkerMeansEveryFile",
    "markMain",
  ],
  // Another build's marker still stands while its files are replaced.
  ['  mainMarker = "none"\n  phase[id]', "  phase[id]", "mainMarkerMeansEveryFile", "renameMain"],
  // Any existing file counts as the executable, as before #17803.
  [
    'if (executable === "whole") phase[id] = AFTER_COPY\n  else if (copies()',
    'if (executable !== "none") phase[id] = AFTER_COPY\n  else if (copies()',
    "onlyAWholeExecutableRuns",
    "clearShellMarker",
  ],
  // The two markers read in the other order.
  [
    `  phase[id] = restoredMarker === build ? "judgeRestored" : "judge"
}

export function checkShellMarker(id: Proc) {
  if (phase[id] !== "judgeRestored" && phase[id] !== "judge") return
  const restored = phase[id] === "judgeRestored"
  const marked = shellMarker === build`,
    `  phase[id] = shellMarker === build ? "judgeRestored" : "judge"
}

export function checkShellMarker(id: Proc) {
  if (phase[id] !== "judgeRestored" && phase[id] !== "judge") return
  const restored = restoredMarker === build
  const marked = phase[id] === "judgeRestored"`,
    "repairInProgressIsNoSecondLoss",
    "checkShellMarker",
  ],
  [
    '  } else phase[id] = bash === build ? "rest" : AFTER_SHELL',
    '  } else phase[id] = bash === build ? "rest" : "refused"',
    "intactPayloadAlwaysStarts",
    "writeTemp",
  ],
  ['if (ok) shellMarker = "none"', "if (ok) shellMarker = build", "shellMarkerMeansEveryFile", "clearShellMarker"],
  ['if (ok) shellMarker = "none"', "", "shellMarkerMeansEveryFile", "renameBash"],
  [
    "  if (ok) removed = false\n  phase[id] = bash === build ?",
    '  if (ok) removed = false\n  phase[id] = bash !== "none" ?',
    "shellMarkerMeansEveryFile",
    "markShell",
  ],
  ['const AFTER_COPY = "sweep"', 'const AFTER_COPY = "running"', "incompleteShellIsRetried", "renameExecutable"],
  ["(whole && marked) ||", "marked ||", "incompleteShellIsRetried", "checkShellMarker"],
  [
    '(whole && marked) || saw[id] === "again" ||',
    "(whole && marked) ||",
    "secondLossIsNotUnpackedAgain",
    "checkShellMarker",
  ],
  [
    'ok ? (saw[id] === "lost" ? "note" : "temp") : AFTER_SHELL',
    'ok ? "temp" : AFTER_SHELL',
    "repairIsRecordedFirst",
    "clearShellMarker",
  ],
  // Another build's repair taken for this one's.
  [
    'restoredMarker === build ? "judgeRestored"',
    'restoredMarker !== "none" ? "judgeRestored"',
    "incompleteShellIsRetried",
    "checkShellMarker",
  ],
  [
    '  if (embedded === "corrupt") phase[id] = "refused"\n  else if (ok',
    "  if (ok",
    "corruptBytesNeverInstalled",
    "renameBash",
  ],
  [
    "temp[id] = false\n  if (ok) bash",
    "if (ok) temp[id] = false\n  if (ok) bash",
    "settledPassLeavesNoTemp",
    "renameBash",
  ],
  // The order before #17729's review: the shell pass ahead of the copy of the executable.
  [
    'AFTER_MAIN = "copy"\nconst AFTER_COPY = "sweep"\nconst AFTER_SHELL = "running"',
    'AFTER_MAIN = "sweep"\nconst AFTER_COPY = "running"\nconst AFTER_SHELL = "copy"',
    "shellNeverTakesTheExecutablesSpace",
    "copyExecutable",
  ],
  [
    '  phase[id] = "check"\n',
    '  temp = { p1: false, p2: false }\n  phase[id] = "check"\n',
    "sweepSparesLiveWriters",
    "sweepLeftovers",
  ],
  // The sweep only for a shell that has to be unpacked, as before #17738.
  ['const AFTER_COPY = "sweep"', 'const AFTER_COPY = "check"', "sweepRemovesOwnLeftover", "copyExecutable"],
]
