import { describe, expect, test } from "bun:test"

import type { OmoSdk, PublicOmoSdkOptions } from "./options"
import type { ScriptOmoSdk, ScriptOmoSdkOptions } from "./script-types"

// Package contract (#15641): omo-ai/sdk publishes these plain types, so a drift from the types the runtime entry is
// built from (the root's rows, the public options) must fail the typecheck. Each sync member is pinned on its own, so a
// changed input, options argument or answer names the member that moved.
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false
type Published = ScriptOmoSdk["sync"]
type Root = OmoSdk["sync"]

const pinned: readonly true[] = [
  true satisfies Equal<ScriptOmoSdk["daemon"]["stopAll"], OmoSdk["daemon"]["stopAll"]>,
  true satisfies Equal<Published["status"], Root["status"]>,
  true satisfies Equal<Published["disable"], Root["disable"]>,
  true satisfies Equal<Published["approve"], Root["approve"]>,
  true satisfies Equal<Published["retirePin"], Root["retirePin"]>,
  true satisfies Equal<Published["ownership"]["list"], Root["ownership"]["list"]>,
  true satisfies Equal<Published["ownership"]["setAside"], Root["ownership"]["setAside"]>,
  true satisfies Equal<Published["ownership"]["use"], Root["ownership"]["use"]>,
  true satisfies Equal<Published["enable"], Root["enable"]>,
  true satisfies Equal<Published["recover"], Root["recover"]>,
  true satisfies Equal<Published, Root>,
  true satisfies Equal<ScriptOmoSdkOptions, Omit<PublicOmoSdkOptions, "threads">>,
  true satisfies Equal<OmoSdk extends ScriptOmoSdk ? true : false, true>,
]

describe("omo-ai/sdk's published types", () => {
  test("#given the plain sync and options types #when compared with the root's #then every one is the same type", () => {
    expect(pinned.every((holds) => holds)).toBe(true)
  })
})
