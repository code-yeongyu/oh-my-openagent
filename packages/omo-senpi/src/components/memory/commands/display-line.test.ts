import { expect, test } from "bun:test"

import { fakeCommandContext } from "./commands.test-support"
import { displayLine, respond } from "./types"

const SECRET = "ghp_AAAABBBBCCCCDDDD1111"

test.each([
  ["behind a zero-width space", `x\u200b${SECRET}`],
  ["behind a control character", `x\u0007${SECRET}`],
  ["split by a zero-width space", "ghp_AAAABBBB\u200bCCCCDDDD1111"],
  ["split by a colour code", "ghp_AAAABBBB\u001b[32mCCCCDDDD1111"],
  ["split by a vertical tab", "ghp_AAAABBBB\vCCCCDDDD1111"],
  ["split by a form feed", "ghp_AAAABBBB\fCCCCDDDD1111"],
  ["split by a carriage return", "ghp_AAAABBBB\rCCCCDDDD1111"],
  ["split by a Hangul filler", "ghp_AAAABBBB\u3164CCCCDDDD1111"],
  ["split by an unfinished sequence", "ghp_AAAABBBB\u001bCCCCDDDD1111"],
])("a secret %s stays masked in a reply, also when the caller has already cleaned the field", (_name, stored) => {
  // given
  const ctx = fakeCommandContext()
  // when
  const replies = [respond(ctx, `before ${stored} after`), respond(ctx, `before ${displayLine(stored)} after`)]
  // then
  for (const reply of replies) {
    expect(reply).toContain("***")
    expect(reply).not.toContain("DDDD1111")
  }
})

test.each([
  ["an unfinished", "Allow deployment\u001b] only after approval"],
  ["a finished", "Allow deployment\u001b] only after approval\u0007"],
  ["a one-character", "Allow deployment\u009d only after approval"],
])("%s terminal sequence can't hide the condition of a rule", (_name, stored) => {
  // given
  const ctx = fakeCommandContext()
  // when
  const reply = respond(ctx, stored)
  // then
  expect(reply).toContain("only after approval")
  expect(reply).not.toMatch(/\p{Cc}/u)
})

test.each(["\t", "\n"])("words around ordinary white space are never masked as one value (%j)", (blank) => {
  // given
  const ctx = fakeCommandContext()
  const stored = `token=example${blank}Never deploy automatically`
  // when
  const reply = respond(ctx, stored)
  // then
  expect(reply).toBe(stored)
  expect(displayLine(stored)).toBe("token=example Never deploy automatically")
})
