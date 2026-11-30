export type BisectRange = { readonly good: string; readonly bad: string }
export type BisectStep =
  | { readonly kind: "culprit"; readonly sha: string }
  | { readonly kind: "test"; readonly mid: string; readonly branch: string }

export const bisectLegs: readonly string[]
export function legOf(checkRunName: string): string | undefined
export function bisectBranch(leg: string, good: string, bad: string): string
export function parseBisectBranch(branch: string): (BisectRange & { readonly leg: string }) | undefined
export function planStep(leg: string, good: string, bad: string, merges: readonly string[]): BisectStep
export function narrow(range: BisectRange, mid: string, outcome: string): BisectRange
