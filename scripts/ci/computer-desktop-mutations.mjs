// Faults for the models of the desktop's user: how a lease ends, what the user approves, and what the Mac backend does.
export const computerDesktopMutations = {
  "computer-macos-key-stroke": [
    ['const elsewhere = key !== "target"', "const elsewhere = false", "keysReachOnlyTheTarget", "press"],
    [
      '  if (phase !== "recorded") return\n  justClicked = false\n  if (front === "app" && userActive) {',
      '  if (phase !== "recorded") return\n  justClicked = false\n  if (false) {',
      "theUsersKeyboardIsNotTaken",
      "keyWindowRecords",
    ],
    [
      'const taken = (front === "app" && !appWasFront) || raised || picked',
      "const taken = false",
      "theWindowTheUserPickedStays",
      "handBack",
    ],
    [" || raised || picked", " || raised", "theWindowTheUserPickedStays", "handBack"],
    [
      'const rekey = lost && front === "own" && ownKey === "original"',
      'const rekey = lost && front === "own"',
      "theWindowPickedInTheUsersOwnAppStaysKey",
      "handBack",
    ],
    ['const posts = held && key === "target"', "const posts = held", "keysReachOnlyTheTarget", "finish"],
    [
      '  if (owed) owed = !works\n  if (owed) {\n    phase = "ending"\n    return\n  }\n',
      "",
      "noPressMeetsAnOwedRelease",
      "press",
    ],
    ['  if (owed) {\n    phase = "ending"\n    return\n  }\n', "", "noPressMeetsAnOwedRelease", "press"],
    ["const posts = works", 'const posts = works && key === "target"', "aStopThatPostsLeavesNothingDown", "stop"],
    [
      'const picked = clicked && front === "app"',
      "const picked = clicked",
      "aClickElsewhereGivesTheWindowBack",
      "handBack",
    ],
  ],
  "computer-macos-background-pointer": [
    ["  if (aimVersion !== windowVersion) return\n", "", "neverPressesAChangedWindow", "press"],
    ["  if (!onSpace) return // press\n", "", "onlyAReleaseIsSentOffSpace", "press"],
    ["  if (!onSpace) return // drag\n", "", "onlyAReleaseIsSentOffSpace", "drag"],
    ["  if (aimVersion !== windowVersion) return // drag\n", "", "neverDragsAChangedWindow", "drag"],
    ["  if (held && refusing) return\n  if (held) {", "  if (held && !refusing) {", "aStopLeavesNothingDown", "stop"],
    [
      "  if (refusing) return\n  held = false\n  releases = releases + 1",
      "  if (refusing) return\n  releases = releases + 1",
      "everyPressOwesOneRelease",
      "lift",
    ],
  ],
}
