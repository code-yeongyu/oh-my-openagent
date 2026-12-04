import type { Namespace } from "./namespaces"

/** `retires_with`: the slice after which no root call returns the code any more; its scenario flips there. */
export type CodeEntry = {
  readonly namespaces: readonly Namespace[]
  readonly next_action: string
  readonly retires_with?: string
}
