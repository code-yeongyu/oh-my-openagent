import type { ThreadToolResult } from "../contracts"
import { failure } from "../tools/internals"

/** A new thread's create already finds an existing thread in every workspace, so only `all_scope: false` is refused. */
export function createScopeRefusal(): ThreadToolResult {
  return failure(
    "invalid_arguments",
    "A create finds an existing thread in every workspace and on every device; all_scope false cannot narrow it. Nothing was done.",
    "Create without all_scope, or with all_scope true.",
    { field: "all_scope" },
  )
}
