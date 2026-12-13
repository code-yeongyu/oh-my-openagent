import { type Answer, confirms, contradicts, unmeasured } from "./hosted-macos-live-questions.ts"

// P2 decision rule (written before the first P2 run): a pid-route row CONFIRMS only when the fixture window's own
// event log holds a press (type 1) and a release (type 2) carrying the cell's tag. A "no" needs a global click that
// reached the same fixture window in the same run; without it the row stays UNMEASURED. The off-Space row also needs
// proof, read from WindowServer, that the window sat on a Space other than the active one while the cells ran.

export type Cell = {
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
  return lines.some((line) => tagged(line, "1", tag)) && lines.some((line) => tagged(line, "2", tag))
}

function summary(cell: Cell): string {
  const arrived = cell.lines.length === 0 ? "window saw nothing" : `window saw ${cell.lines.slice(0, 6).join(" | ")}`
  return `${cell.recipe}/${cell.focus} tag=${cell.tag}: ${echoed(cell.lines, cell.tag) ? "ECHO" : "no echo"}; ${arrived}${cell.note === "" ? "" : `; ${cell.note}`}`
}

export function decidePidRow(cells: readonly Cell[], control: Control, placement: Placement): Answer {
  const matrix = cells.map(summary).join("; ")
  const { offSpace } = placement
  if (offSpace !== null && !offSpace.proven)
    return unmeasured(`the window was not proven to sit on another Space (${offSpace.note}); ${matrix}`)
  const where = offSpace === null ? "" : `placement ${offSpace.note}; `
  const echoes = cells.filter((cell) => echoed(cell.lines, cell.tag))
  if (echoes.length > 0) {
    const names = echoes.map((cell) => `${cell.recipe}/${cell.focus}`).join(", ")
    return confirms(
      `tagged press and release reached the fixture window for ${names}; ${where}control: ${control.note}; ${matrix}`,
    )
  }
  if (!control.reached)
    return unmeasured(
      `no cell echoed and the global-click control did not reach the fixture (${control.note}); ${matrix}`,
    )
  return contradicts(
    `no cell echoed while a global click reached the same fixture (${control.note}); ${where}${matrix}`,
  )
}
