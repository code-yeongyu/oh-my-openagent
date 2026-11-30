// The terminals the 5.2 check admits on each platform, and the desktop app (the security owner's ruling on #15644): the one
// list every person-only verb names when a holder the list does not admit refused it, so a later list change reaches them
// all (the LEAD's ruling on #15601).
export const ADMITTED_TERMINAL_HOSTS =
  "Alacritty, kitty, GNOME Terminal or xterm on this machine (on macOS: Terminal or Ghostty), not over ssh or inside tmux or screen, or use the desktop app"

export const runItInAnAdmittedTerminal = (command: string): string =>
  `Run ${command} yourself in ${ADMITTED_TERMINAL_HOSTS}.`
