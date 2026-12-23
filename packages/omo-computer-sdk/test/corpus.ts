import type { ComputerStep } from "../src/index.ts"

const type = (text: string) => ({ method: "typeText", params: { target: "101", text } }) as const
const click = (target: string) => ({ method: "click", params: { target, x: 10, y: 10 } }) as const
const capture = { method: "capture", params: { target: "101" } } as const
const observe = { method: "observe", params: { target: "101" } } as const

/** What one cell of the corpus must look like, whichever engine served it. */
interface Expected {
  /** Input that reached the desktop, in order. */
  readonly delivered: readonly string[]
  /** Reports the caller holds, one audit ID each. */
  readonly reports: number
  /** The step that ended the cell early, with the engine's own code, reason and fresh generation. */
  readonly failure: {
    readonly step: number
    readonly code: string
    readonly reason: string | null
    readonly observed: boolean
  } | null
}

interface Cell {
  readonly name: string
  readonly steps: readonly ComputerStep[]
  readonly expected: Expected
}

/** One session, replayed in order. A refused cell must keep blocking input until a fresh observe. */
export const corpus: readonly Cell[] = [
  {
    name: "a refused second step never sends the tail",
    steps: [type("before"), click("101"), type("tail"), type("tail")],
    expected: {
      delivered: ["text before"],
      reports: 1,
      failure: { step: 2, code: "InvalidCoordinateFrame", reason: "frame_required", observed: true },
    },
  },
  {
    name: "a caught refusal still blocks the next input",
    steps: [type("caught")],
    expected: {
      delivered: [],
      reports: 0,
      failure: { step: 1, code: "ControlRequired", reason: "needs_observe", observed: false },
    },
  },
  {
    name: "observing the window unlocks input",
    steps: [observe, type("after")],
    expected: { delivered: ["text after"], reports: 1, failure: null },
  },
  {
    name: "reads and inputs keep their order",
    steps: [{ method: "displays", params: {} }, capture, click("101"), type("\u754c ${x} ' `"), type("second")],
    expected: { delivered: ["click", "text \u754c ${x} ' `", "text second"], reports: 3, failure: null },
  },
]
