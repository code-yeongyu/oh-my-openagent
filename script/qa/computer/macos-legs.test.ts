import { expect, test } from "bun:test"

import { executableIn } from "./macos-legs.ts"

test("the executable is the last one cargo names, and none is an error", () => {
  const messages = [
    '{"executable":null}',
    '{"executable":"/t/build-script"}',
    "note",
    '{"executable":"/t/engine"}',
    "{}",
  ]
  expect(executableIn(messages.join("\n"))).toBe("/t/engine")
  expect(() => executableIn('{"executable":null}')).toThrow("cargo named no executable")
})
