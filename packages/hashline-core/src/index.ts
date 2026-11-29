export type { ReplaceEdit, AppendEdit, PrependEdit, HashlineEdit } from "./types"
export { computeLineHash } from "./hash-computation"
export { HashlineMismatchError } from "./validation"
export type { LineRef } from "./validation"
export { applyHashlineEditsWithReport } from "./edit-operations"
export type { HashlineApplyReport } from "./edit-operations"
export {
  applySetLine,
  applyReplaceLines,
  applyInsertAfter,
  applyInsertBefore,
  applyAppend,
  applyPrepend,
} from "./edit-operation-primitives"
export { getEditLineNumber, collectLineRefs, detectOverlappingRanges } from "./edit-ordering"
export { dedupeEdits } from "./edit-deduplication"
export {
  stripLinePrefixes,
  toNewLines,
  restoreLeadingIndent,
  stripInsertAnchorEcho,
  stripInsertBeforeEcho,
  stripInsertBoundaryEcho,
  stripRangeBoundaryEcho,
} from "./edit-text-normalization"
export { canonicalizeFileText, restoreFileText } from "./file-text-canonicalization"
export type { FileTextEnvelope } from "./file-text-canonicalization"
export {
  stripTrailingContinuationTokens,
  stripMergeOperatorChars,
  restoreOldWrappedLines,
  maybeExpandSingleLineMerge,
  restoreIndentForPairedReplacement,
  autocorrectReplacementLines,
} from "./autocorrect-replacement-lines"
export { normalizeHashlineEdits } from "./normalize-edits"
export type { RawHashlineEdit } from "./normalize-edits"
export { createHashlineChunkFormatter } from "./hashline-chunk-formatter"
export type { HashlineChunkFormatter } from "./hashline-chunk-formatter"
export type { HashlineStreamOptions } from "./hash-computation"
export { generateUnifiedDiff, countLineDiffs } from "./diff-utils"
export { generateHashlineDiff } from "./hashline-edit-diff"
