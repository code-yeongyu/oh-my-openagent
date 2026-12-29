import type { Json } from "./hosted-macos-live-host.ts"

// Grades the background pointer route's hosted leg from what the fixture window itself logged.

export type LegVerdict = "PASS" | "FAIL" | "UNMEASURED" | "OWED"
export type Leg = { readonly id: string; readonly verdict: LegVerdict; readonly evidence: string }

export type ClickRead = {
  readonly aim: { readonly x: number; readonly y: number }
  readonly tag: number
  readonly window: number
  readonly lines: readonly string[]
  readonly answer: Json
  /** Another app was in front before the click, and which pid was in front after it. */
  readonly otherFrontBefore: boolean
  readonly otherFrontAfter: boolean
}

/** Window receipts ("1 <x> <y> ... wn=<window> tag=<tag>") of the tag at the aim; the primer taps land elsewhere. */
function receipts(read: ClickRead, type: "1" | "2"): number {
  return read.lines.filter((line) => {
    const [kind, x, y, ...rest] = line.split(" ")
    return (
      kind === type &&
      Math.abs(Number(x) - read.aim.x) <= 1 &&
      Math.abs(Number(y) - read.aim.y) <= 1 &&
      rest.includes(`wn=${read.window}`) &&
      rest.includes(`tag=${read.tag}`)
    )
  }).length
}

function evidenceOf(read: ClickRead): string {
  const saw = read.lines.length === 0 ? "nothing" : read.lines.join(" | ")
  return `answer ${JSON.stringify(read.answer)}; press=${receipts(read, "1")} release=${receipts(read, "2")}; other app front before=${read.otherFrontBefore} after=${read.otherFrontAfter}; window saw ${saw}`
}

export function gradeClick(id: string, read: ClickRead): Leg {
  const evidence = evidenceOf(read)
  if (!read.otherFrontBefore) return { id, verdict: "UNMEASURED", evidence: `no other app was in front; ${evidence}` }
  const once = receipts(read, "1") === 1 && receipts(read, "2") === 1
  const verdict = once && read.answer.accepted === 3 && read.otherFrontAfter ? "PASS" : "FAIL"
  return { id, verdict, evidence }
}

/** The effect on a control: a click acts once. A lost release leaves 0 toggles, a second click 2. */
export function gradeToggle(read: ClickRead, toggles: number): Leg {
  const evidence = `checkbox toggles=${toggles}; ${evidenceOf(read)}`
  const measured = read.otherFrontBefore
  const once = toggles === 1 && read.answer.accepted === 3 && read.otherFrontAfter
  return { id: "bg-click-acts-once", verdict: measured ? (once ? "PASS" : "FAIL") : "UNMEASURED", evidence }
}

/** The title bar refusal: a typed answer and a window that logged nothing. */
export function gradeTitleBar(read: ClickRead): Leg {
  const { refused } = read.answer
  const typed =
    typeof refused === "object" && refused !== null && Reflect.get(refused, "reason") === "provider_self_activates"
  const verdict = typed && read.answer.accepted === 0 && read.lines.length === 0 ? "PASS" : "FAIL"
  return { id: "bg-title-bar-refused", verdict, evidence: evidenceOf(read) }
}

/** The dual post must be seen twice; otherwise the once-only rows prove nothing. */
export function gradeDualControl(read: ClickRead): Leg {
  const twice = receipts(read, "1") === 2 && receipts(read, "2") === 2
  return { id: "dual-post-control", verdict: twice ? "PASS" : "UNMEASURED", evidence: evidenceOf(read) }
}

/** The off-Space verdict of this run's own P2 ledger; anything but CONFIRMS keeps the leg owed. */
export function offSpaceGate(ledger: string, image: string): { readonly open: boolean; readonly note: string } {
  const row = ledger
    .split("\n")
    .map((line) => line.split("\t"))
    .find((cells) => cells[0] === "post-to-pid-off-space" && cells[1] === image)
  if (row === undefined) return { open: false, note: `P2 wrote no post-to-pid-off-space row for ${image}` }
  return { open: row[2] === "CONFIRMS", note: `P2 post-to-pid-off-space is ${row[2]} on ${image}: ${row[3] ?? ""}` }
}

/** Only a FAIL is red. OWED and UNMEASURED are printed as such and are never counted as a pass. */
export function summary(legs: readonly Leg[]): { readonly text: string; readonly exitCode: 0 | 1 } {
  const count = (verdict: LegVerdict) => legs.filter((leg) => leg.verdict === verdict).length
  const rows = legs.map((leg) => [leg.id, leg.verdict, leg.evidence.replace(/[\t\r\n]+/g, " ")].join("\t"))
  const totals = `BG_CLICK pass=${count("PASS")} fail=${count("FAIL")} unmeasured=${count("UNMEASURED")} owed=${count("OWED")}`
  return { text: [...rows, totals].join("\n"), exitCode: count("FAIL") > 0 ? 1 : 0 }
}
