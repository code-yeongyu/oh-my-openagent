import { type Answer, confirms, contradicts, unmeasured } from "./hosted-macos-live-questions.ts"

// RecordingWindow writes numeric event types. The app monitor's app1/app2 records are not window receipts.
export type Cell = {
  readonly measured: boolean
  readonly recipe: string
  readonly focus: string
  readonly tag: number
  readonly lines: readonly string[]
  readonly note: string
}

export type Control = { readonly reached: boolean; readonly note: string }

export type Placement = { readonly offSpace: { readonly proven: boolean; readonly note: string } | null }

function tagged(line: string, type: string, tag: number): boolean {
  return line.startsWith(`${type} `) && line.split(" ").includes(`tag=${tag}`)
}

export function echoed(lines: readonly string[], tag: number): boolean {
  if (!Number.isSafeInteger(tag) || tag <= 0) return false
  const down = lines.findIndex((line) => tagged(line, "1", tag))
  return down >= 0 && lines.some((line, index) => index > down && tagged(line, "2", tag))
}

function summary(cell: Cell): string {
  const arrived = cell.lines.length === 0 ? "window saw nothing" : `window saw ${cell.lines.slice(0, 6).join(" | ")}`
  const result = !cell.measured ? "unmeasured" : echoed(cell.lines, cell.tag) ? "ECHO" : "no echo"
  return `${cell.recipe}/${cell.focus} tag=${cell.tag}: ${result}; ${arrived}${cell.note === "" ? "" : `; ${cell.note}`}`
}

export function decidePidRow(cells: readonly Cell[], control: Control, placement: Placement): Answer {
  const matrix = cells.map(summary).join("; ")
  const { offSpace } = placement
  if (!control.reached) return unmeasured(`global-click control did not reach the fixture (${control.note}); ${matrix}`)
  if (offSpace !== null && !offSpace.proven)
    return unmeasured(`the window was not proven to sit on another Space (${offSpace.note}); ${matrix}`)
  const where = offSpace === null ? "" : `placement ${offSpace.note}; `
  const measured = cells.filter((cell) => cell.measured)
  if (!measured.length || measured.length !== cells.length)
    return unmeasured(`incomplete pid-route matrix; ${where}control: ${control.note}; ${matrix}`)
  const echoes = measured.filter((cell) => echoed(cell.lines, cell.tag))
  if (echoes.length > 0) {
    const names = echoes.map((cell) => `${cell.recipe}/${cell.focus}`).join(", ")
    return confirms(
      `tagged press and release reached the fixture window for ${names}; ${where}control: ${control.note}; ${matrix}`,
    )
  }
  return contradicts(
    `no cell echoed while a global click reached the same fixture (${control.note}); ${where}${matrix}`,
  )
}
