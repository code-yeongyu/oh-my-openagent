import type { ThreadToolFailure } from "../errors"

/** What a resume answers (control/resume.ts), apart from it so a type-only reader reaches no resume machinery (#15641). */
export type ResumeAnswer =
  | {
      readonly kind: "ok"
      readonly thread: string
      readonly resumed: true
      readonly turn_started: boolean
      readonly held_deliveries?: number | null
    }
  | { readonly kind: "error"; readonly error: ThreadToolFailure }
