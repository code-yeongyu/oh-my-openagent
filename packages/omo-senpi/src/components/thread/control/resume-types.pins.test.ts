import { describe, expect, test } from "bun:test"

import type { threadToolFailure } from "../errors"
import type { ResumeAnswer } from "./resume-types"

// Exact two-way type equality: optional, readonly and literal differences all make it false, unlike mutual
// assignability. A pin that is false makes its `true` row a type error, so drift fails the package typecheck.
type Exact<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false

/** A refused resume carries exactly what threadToolFailure builds, as the answer was declared before it moved. */
const pin: Exact<
  Extract<ResumeAnswer, { readonly kind: "error" }>["error"],
  ReturnType<typeof threadToolFailure>
> = true

describe("the resume answer's plain type", () => {
  test("#given a refused resume #when its error is compared with what threadToolFailure builds #then they are exactly equal", () => {
    expect(pin).toBe(true)
  })
})
