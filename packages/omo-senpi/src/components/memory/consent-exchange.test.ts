import { expect, test } from "bun:test"
import { resolveClaimReceipt } from "@oh-my-opencode/memory-core"

import { pendingConsentExchange } from "./consent-exchange"

test("an agent reply cannot grant consent or expose a previous approval", () => {
  // given
  const proposal = { type: "message", message: { role: "assistant", content: "Save this?" } }
  const reply = { type: "message", message: { role: "user", content: "ok" } }
  const agent = { ...reply, inputAttribution: "agent" }
  const receipt = (branch: readonly unknown[]) =>
    resolveClaimReceipt({ source: "user", userQuote: "ok" }, pendingConsentExchange(branch, "call"))

  // when
  const automated = receipt([proposal, agent])
  const superseded = receipt([proposal, reply, agent])

  // then
  expect(automated).toEqual({ source: "agent", downgraded: true })
  expect(superseded).toEqual({ source: "agent", downgraded: true })
  expect(receipt([proposal, reply]).source).toBe("user")
  expect(receipt([proposal, { ...reply, inputAttribution: "user" }]).source).toBe("user")
})
