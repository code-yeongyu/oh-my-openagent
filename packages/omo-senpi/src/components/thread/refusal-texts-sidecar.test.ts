import { describe, expect, it } from "bun:test"

import { THREAD_CLIENT_UNAVAILABLE } from "./errors"
import { sidecarTable } from "./refusal-texts"
import { REFUSAL_TEXTS } from "./refusal-texts-table"

// #16252 review: a sidecar that loads but exports no table (an older omo-thread-client.js) is a failed load, never an
// installed undefined table.
describe("the table a loaded thread client sidecar exports", () => {
  it("#given a sidecar with the table #when it is read #then that table is installed", () => {
    expect(sidecarTable({ REFUSAL_TEXTS })).toBe(REFUSAL_TEXTS)
  })

  for (const [label, runtime] of [
    ["no module object", undefined],
    ["no REFUSAL_TEXTS export", {}],
  ] as const)
    it(`#given ${label} #when it is read #then it fails with the fixed sidecar code`, () => {
      expect(() => sidecarTable(runtime)).toThrow(THREAD_CLIENT_UNAVAILABLE)
    })
})
