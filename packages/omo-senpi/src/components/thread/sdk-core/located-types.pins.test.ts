import { describe, expect, test } from "bun:test"

import type { AddressEntry } from "../address-book"
import type { LocatedThread } from "./located-types"

// Exact two-way type equality: optional, readonly and literal differences all make it false, unlike mutual
// assignability. A pin that is false makes its `true` row a type error, so drift fails the package typecheck.
type Exact<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false

/** LocatedThread as it was derived from the address book, flattened so the comparison is of members, not of spelling. */
type FromAddressBook = Pick<
  AddressEntry,
  "thread_id" | "title" | "cwd" | "status" | "session_path" | "endpoint" | "surface" | "alive"
> & { readonly device?: string; readonly address?: string }
type Flat<T> = { [K in keyof T]: T[K] }

const pin: Exact<LocatedThread, Flat<FromAddressBook>> = true

describe("the located thread's plain type", () => {
  test("#given the address book's entry #when the located thread's written-out type is compared with the fields it takes #then they are exactly equal", () => {
    expect(pin).toBe(true)
  })
})
