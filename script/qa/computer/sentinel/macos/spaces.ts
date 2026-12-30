import type { Helper } from "./helper.ts"
import type { MacSession, WayBack } from "./session.ts"

// The Space plant needs a second Space. A fresh hosted macOS session has one, so the self-test adds one through
// Mission Control's own "add desktop" button (System Events, the accessibility route the QA session grants) before the
// typist starts. The Spaces bar shows that button only while the pointer is at the top edge, and only a real pointer
// event (not a warp) opens it, so Mission Control is opened first and the planter then moves the pointer there. The
// result is reported, never assumed: the Space plant itself checks the count again. Mission Control takes a
// machine-dependent time to show (a loaded guest took about 3 s), so the setup waits for the Dock to report its
// group, under a deadline, instead of a fixed pause. macOS 27 shows Mission Control without that group, so a host
// there needs its second Space beforehand; a host that already has one is left as it is.

const MISSION_CONTROL_DEADLINE_MS = 10_000
const MISSION_CONTROL_SHOWN = `tell application "System Events" to tell process "Dock" to exists group "Mission Control"`

const ADD_DESKTOP = `
tell application "System Events"
  tell process "Dock"
    set clicked to false
    set seen to {}
    try
      set bar to group "Spaces Bar" of group 1 of group "Mission Control"
      repeat with candidate in (buttons of bar)
        set label to description of candidate
        set end of seen to label
        if label is "add desktop" then
          click candidate
          set clicked to true
          exit repeat
        end if
      end repeat
    on error message
      set end of seen to "no Spaces Bar: " & message
      try
        repeat with child in (UI elements of group "Mission Control")
          set end of seen to (role of child) & ":" & (description of child)
        end repeat
      on error inner
        set end of seen to "no Mission Control group: " & inner
      end try
    end try
  end tell
  delay 1
end tell
set AppleScript's text item delimiters to "|"
return (clicked as text) & " seen=" & (seen as text)
`

async function output(command: readonly string[]): Promise<{ code: number; text: string }> {
  const child = Bun.spawn([...command], { stdout: "pipe", stderr: "pipe" })
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  return { code, text: (code === 0 ? stdout : stderr).trim().slice(0, 400) }
}

// Symbolic hotkeys 79 and 81 are "Move left/right a space" (Control-Left/Right). A hosted image may ship them off;
// they are turned on for this QA session and the settings are re-read so the Space plant can use them.
async function enableSpaceHotkeys(): Promise<string> {
  for (const [id, key] of [
    ["79", "123"],
    ["81", "124"],
  ] as const) {
    const value = `<dict><key>enabled</key><true/><key>value</key><dict><key>parameters</key><array><integer>65535</integer><integer>${key}</integer><integer>8650752</integer></array><key>type</key><string>standard</string></dict></dict>`
    const written = await output([
      "/usr/bin/defaults",
      "write",
      "com.apple.symbolichotkeys",
      "AppleSymbolicHotKeys",
      "-dict-add",
      id,
      value,
    ])
    if (written.code !== 0) return `hotkey_${id}_failed:${written.text}`
  }
  const reread = await output([
    "/System/Library/PrivateFrameworks/SystemAdministration.framework/Resources/activateSettings",
    "-u",
  ])
  return reread.code === 0 ? "hotkeys=on" : `hotkeys_reread_failed:${reread.text}`
}

// None of the accessibility notifications the sentinel observes fires when Mission Control shows, so the Dock's
// Mission Control group is read until it exists.
async function missionControlShown(deadlineMs: number): Promise<boolean> {
  const until = Date.now() + deadlineMs
  while (Date.now() < until) {
    const shown = await output(["/usr/bin/osascript", "-e", MISSION_CONTROL_SHOWN])
    if (shown.code === 0 && shown.text === "true") return true
    await Bun.sleep(250)
  }
  return false
}

// Escape goes through the planter, whose posts are refused off the console, never through System Events.
async function closeMissionControl(planter: Helper): Promise<void> {
  const escaped = planter.next((line) => line.ctl === "escaped", 3_000, "Escape to close Mission Control")
  planter.send("escape")
  await escaped
}

export async function ensureSecondSpace(session: MacSession): Promise<string> {
  const { planter } = session
  if (planter === undefined) return "no_planter"
  const hotkeys = await enableSpaceHotkeys()
  const counted = planter.next((line) => line.ctl === "spaces", 3_000, "the number of Spaces")
  planter.send("spaces")
  const { count } = await counted
  if (typeof count === "number" && count >= 2) return `already_${count} ${hotkeys}`
  const opened = await output(["/usr/bin/open", "-a", "Mission Control"])
  if (opened.code !== 0) return `mission_control_failed:${opened.text}`
  if (!(await missionControlShown(MISSION_CONTROL_DEADLINE_MS))) {
    // Mission Control may still show after the deadline; Escape closes it so it does not sit over the trials.
    await closeMissionControl(planter)
    return `mission_control_not_shown_within_${MISSION_CONTROL_DEADLINE_MS}ms ${hotkeys}`
  }
  const hovered = planter.next((line) => line.ctl === "hovered", 3_000, "pointer at the top edge")
  planter.send("hover-top")
  await hovered
  await Bun.sleep(1_000)
  const clicked = await output(["/usr/bin/osascript", "-e", ADD_DESKTOP])
  await closeMissionControl(planter)
  await Bun.sleep(1_000)
  const added = clicked.code === 0 ? `add_desktop_clicked=${clicked.text}` : `add_desktop_failed:${clicked.text}`
  return `${added} ${hotkeys}`
}

const ARROW = { left: 123, right: 124 } as const

/** Moves one Space with Control-Arrow, posted by the planter behind its console check. */
async function moveSpace(session: MacSession, direction: keyof typeof ARROW): Promise<void> {
  const { planter } = session
  if (planter === undefined) throw new Error("no planter to move Spaces with")
  const moved = planter.next((line) => line.ctl === "space_moved", 5_000, `the Space to the ${direction}`)
  planter.send(`move-space ${ARROW[direction]}`)
  if ((await moved).switched !== true) throw new Error(`no Space to the ${direction} was shown`)
}

/** Leaves the windows that are open now on the first desktop and shows the second one; answers the way back. */
export async function secondDesktop(session: MacSession): Promise<WayBack> {
  console.log(`SETUP spaces=${await ensureSecondSpace(session)}`)
  await moveSpace(session, "right")
  return () => moveSpace(session, "left")
}

/** Does `work` on the second desktop and goes back, also when it failed: the next leg starts on the first one. */
export async function onSecondDesktop<T>(session: MacSession, work: () => Promise<T>): Promise<T> {
  const back = () => moveSpace(session, "left")
  const result = await work().catch(async (error: unknown) => {
    // After a lost console the way back is refused with the very error that is thrown here anyway.
    await back().catch((stuck: unknown) => stuck !== error && console.error(stuck))
    throw error
  })
  await back()
  return result
}
