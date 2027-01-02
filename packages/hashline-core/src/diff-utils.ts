import { createTwoFilesPatch } from "diff"

export function generateUnifiedDiff(oldContent: string, newContent: string, filePath: string): string {
  return createTwoFilesPatch(filePath, filePath, oldContent, newContent, undefined, undefined, { context: 3 })
}

export function countLineDiffs(unifiedDiff: string): { additions: number; deletions: number } {
  const lines = unifiedDiff.split("\n")
  const firstHunk = lines.findIndex((line) => line.startsWith("@@ "))
  const hunkLines = firstHunk === -1 ? [] : lines.slice(firstHunk)

  return {
    additions: hunkLines.filter((line) => line.startsWith("+")).length,
    deletions: hunkLines.filter((line) => line.startsWith("-")).length,
  }
}
