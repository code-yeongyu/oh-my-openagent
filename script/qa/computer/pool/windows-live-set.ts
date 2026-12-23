// The Windows legs of the live set, what proves each, and the one place that counts them. A leg that no hosted runner
// can carry is owed with its reason. Counting it as anything else refuses the whole set, so no SET line is printed.

import { receiptLine, type ScenarioReceipt, summarizeSet } from "./live-set.ts"
import { type Facts, type Reading, verdictElevated, verdictMixedDpi } from "./windows-full-verdicts.ts"

export const RUNNERS = {
  x64: { label: "windows-latest", processor: "X64" },
  arm64: { label: "windows-11-arm", processor: "ARM64" },
} as const
export type Runner = keyof typeof RUNNERS

type Proof =
  /** One native test, and the conformance cells it has to print. */
  | { readonly kind: "test"; readonly test: string; readonly cells?: readonly string[] }
  /** The facts of script/qa/computer/probes/hosted-windows-live.ps1. */
  | { readonly kind: "probe"; readonly judge: (facts: Facts) => Reading }
  | { readonly kind: "none" }

export type WindowsLeg = {
  readonly leg: string
  /** The job of computer-live-windows-lease.yml that records it. */
  readonly job: string
  readonly proof: Proof
  readonly oracle: string
  readonly refusal: string
  readonly owed?: Partial<Readonly<Record<Runner, string>>>
}

const guard = (leg: string, test: string, refusal: string): WindowsLeg => ({
  leg,
  job: "input-guard",
  proof: { kind: "test", test: `guard::os::live_tests::${test}` },
  oracle: "input the app in front received",
  refusal,
})

const uncarried = (leg: string, reason: string): WindowsLeg => ({
  leg,
  job: "none",
  proof: { kind: "none" },
  oracle: "none",
  refusal: "none",
  owed: { x64: reason, arm64: reason },
})

export const WINDOWS_LEGS: readonly WindowsLeg[] = [
  {
    leg: "lease-press",
    job: "foreground",
    proof: { kind: "test", test: "a_leased_press_lands_and_the_desktop_comes_back" },
    oracle: "fixture process report and low-level hooks",
    refusal: "the hook check fails for input with tag 0",
  },
  {
    leg: "lease-cells",
    job: "foreground",
    proof: {
      kind: "test",
      test: "cells::leased_cells_leave_the_desktop_as_it_was",
      cells: ["windows/console/native/click/px/foreground", "windows/console/native/typeText/px/foreground"],
    },
    oracle: "fixture process report and eight desktop reads before and after each lease",
    refusal: "the held lease reads differently from its origin",
  },
  {
    leg: "lease-desktop",
    job: "foreground",
    proof: { kind: "test", test: "a_lease_visits_another_desktop_and_comes_back" },
    oracle: "virtual desktop manager",
    refusal: "the origin is not on the visited desktop",
  },
  guard("guard-key", "a_second_process_key_is_dropped_and_ends_the_lease", "without a lease the key arrives"),
  guard(
    "guard-pointer",
    "a_second_process_pointer_move_yields_only_with_the_mouse_hook",
    "without the mouse hook the move does not yield",
  ),
  guard(
    "guard-mouse",
    "a_second_process_click_passes_with_the_engines_tag_and_is_withheld_without_it",
    "the same click without the tag is withheld",
  ),
  guard(
    "guard-escape",
    "an_escape_gives_the_desktop_back_while_the_session_is_busy",
    "engine input after the Escape is dropped",
  ),
  guard(
    "guard-thread",
    "a_dead_or_suspended_hook_thread_gives_the_input_back_and_ends_the_lease",
    "the poll reports the lost guard",
  ),
  guard(
    "guard-process",
    "a_killed_or_suspended_guard_process_gives_the_input_back",
    "the live guard withholds the same key",
  ),
  {
    leg: "presence",
    job: "presence",
    proof: { kind: "test", test: "the_lease_border_is_left_out_of_monitor_frames_and_lets_clicks_through" },
    oracle: "monitor frames and fixture process report",
    refusal: "without its capture flag the border is in the frame and without click-through it eats the press",
  },
  {
    leg: "capture-marker-pixels",
    job: "capture",
    proof: { kind: "test", test: "capture_marker_pixels" },
    oracle: "marker window pixels",
    refusal: "a closed window is WindowNotFound",
  },
  {
    leg: "capture-session0-refused",
    job: "capture",
    proof: { kind: "test", test: "capture_session0_refused" },
    oracle: "session id of the SYSTEM task",
    refusal: "PermissionDenied not_interactive",
  },
  {
    leg: "virtual-desktop",
    job: "placement-reader",
    proof: {
      kind: "test",
      test: "owned_fixture_current_and_unavailable_are_classified_without_foreground_changes",
    },
    oracle: "a window the probe owns",
    refusal: "a destroyed window reads unknown",
  },
  {
    leg: "elevated",
    job: "boundary",
    proof: { kind: "probe", judge: verdictElevated },
    oracle: "input the elevated fixture received",
    refusal: "medium integrity input is dropped while the elevated control lands",
  },
  {
    leg: "mixed-dpi",
    job: "boundary",
    proof: { kind: "probe", judge: verdictMixedDpi },
    oracle: "effective DPI of each monitor",
    refusal: "the primary monitor keeps its own DPI",
    owed: { arm64: "the pinned virtual display driver is built for x64 only" },
  },
  uncarried("lock", "a locked hosted session cannot be unlocked again (measured on x64 only)"),
  uncarried(
    "disconnect",
    "a hosted session reconnects by itself, so it cannot be held disconnected (measured on x64 only)",
  ),
  uncarried(
    "secure-desktop",
    "hosted runners elevate without a prompt, so the secure desktop never appears (measured on x64 only)",
  ),
]

function problemOf(leg: WindowsLeg, runner: Runner, rows: readonly ScenarioReceipt[]): string | undefined {
  const [row] = rows
  if (row === undefined || rows.length > 1) return `has ${rows.length} receipts, not one`
  const { outcome } = row
  if (leg.owed?.[runner] === undefined)
    return outcome.kind === "owed" || outcome.kind === "blocked"
      ? `was counted as ${outcome.kind}, and this runner carries it`
      : undefined
  if (outcome.kind !== "owed") return `was counted as ${outcome.kind}, and this runner cannot carry it`
  return outcome.reason.trim() === "" ? "is owed without a reason" : undefined
}

/** The receipt lines and the SET line of one runner, or why its receipts cannot be counted. */
export function summarizeWindows(
  runner: Runner,
  receipts: readonly ScenarioReceipt[],
  cores: number,
): { readonly lines: readonly string[]; readonly exitCode: number } {
  const os = `windows/${runner}`
  const refused = WINDOWS_LEGS.flatMap((leg) => {
    const rows = receipts.filter((row) => row.scenario === leg.leg)
    const problem = problemOf(leg, runner, rows)
    return problem === undefined ? [] : [`REFUSED ${os} ${leg.leg} ${problem}`]
  })
  for (const { scenario } of receipts)
    if (!WINDOWS_LEGS.some((leg) => leg.leg === scenario)) refused.push(`REFUSED ${os} ${scenario} is not a leg`)
  const lines = receipts.map((row) => receiptLine(row, cores))
  if (refused.length > 0) return { lines: [...lines, ...refused], exitCode: 1 }
  const { line, exitCode } = summarizeSet(os, receipts, cores)
  return { lines: [...lines, line], exitCode }
}
