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
      'const picked = clicked && front === "app"',
      "const picked = clicked",
      "aClickElsewhereGivesTheWindowBack",
      "handBack",
    ],
  ],
}
