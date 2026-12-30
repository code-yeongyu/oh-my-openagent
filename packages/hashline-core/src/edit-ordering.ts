import { parseLineRef } from "./validation"
import type { HashlineEdit } from "./types"

export function getEditLineNumber(edit: HashlineEdit): number {
  switch (edit.op) {
    case "replace":
      return parseLineRef(edit.end ?? edit.pos).line
    case "append":
      return edit.pos ? parseLineRef(edit.pos).line : Number.NEGATIVE_INFINITY
    case "prepend":
      return edit.pos ? parseLineRef(edit.pos).line : Number.NEGATIVE_INFINITY
    default:
      return Number.POSITIVE_INFINITY
  }
}

export function collectLineRefs(edits: HashlineEdit[]): string[] {
  return edits.flatMap((edit) => {
    switch (edit.op) {
      case "replace":
        return edit.end ? [edit.pos, edit.end] : [edit.pos]
      case "append":
      case "prepend":
        return edit.pos ? [edit.pos] : []
      default:
        return []
    }
  })
}

export function detectOverlappingRanges(edits: HashlineEdit[]): string | null {
  const ranges: { start: number; end: number; idx: number }[] = []
  for (let i = 0; i < edits.length; i++) {
    const edit = edits[i]
    if (edit.op !== "replace") continue
    const start = parseLineRef(edit.pos).line
    const end = edit.end ? parseLineRef(edit.end).line : start
    ranges.push({ start, end, idx: i })
  }

  ranges.sort((a, b) => a.start - b.start || a.end - b.end)
  for (let i = 1; i < ranges.length; i++) {
    const prev = ranges[i - 1]
    const curr = ranges[i]
    if (curr.start <= prev.end) {
      return (
        `Overlapping range edits detected: ` +
        `edit ${prev.idx + 1} (lines ${prev.start}-${prev.end}) overlaps with ` +
        `edit ${curr.idx + 1} (lines ${curr.start}-${curr.end}). ` +
        `Merge them into one replace.`
      )
    }
  }

  for (let i = 0; i < edits.length; i++) {
    const edit = edits[i]
    if (edit.op === "replace" || !edit.pos) continue
    const line = parseLineRef(edit.pos).line
    const lineAbove = edit.op === "append" ? line : line - 1
    const range = ranges.find(({ start, end }) => start <= lineAbove && lineAbove < end)
    if (range) {
      return (
        `Overlapping range edits detected: ` +
        `edit ${i + 1} (${edit.op} at line ${line}) inserts inside ` +
        `edit ${range.idx + 1} (lines ${range.start}-${range.end}). ` +
        `Put the inserted lines into that replace.`
      )
    }
  }
  return null
}
