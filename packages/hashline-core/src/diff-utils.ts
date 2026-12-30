import { createTwoFilesPatch, diffLines } from "diff"
import { computeLineHash } from "./hash-computation"

export function generateUnifiedDiff(oldContent: string, newContent: string, filePath: string): string {
  return createTwoFilesPatch(filePath, filePath, oldContent, newContent, undefined, undefined, { context: 3 })
}

export function countLineDiffs(oldContent: string, newContent: string): { additions: number; deletions: number } {
  let additions = 0
  let deletions = 0

  for (const part of diffLines(oldContent, newContent)) {
    if (part.added) {
      additions += part.count
    } else if (part.removed) {
      deletions += part.count
    }
  }

  return { additions, deletions }
}
