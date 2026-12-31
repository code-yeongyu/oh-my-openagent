import { expect, test } from "bun:test"
import { resolveClaimReceipt } from "@oh-my-opencode/memory-core"

import { pendingConsentExchange } from "./consent-exchange"
import { projectSessionEntries } from "./journal-wiring"

test("an agent reply cannot grant consent or expose a previous approval", () => {
  // given
  const proposal = { type: "message", message: { role: "assistant", content: "Save this?" } }
  const reply = { type: "message", message: { role: "user", content: "ok" } }
  const person = { ...reply, inputAttribution: "user", inputUnchanged: true }
  const agent = { ...reply, inputAttribution: "agent" }
  const receipt = (branch: readonly unknown[]) =>
    resolveClaimReceipt({ source: "user", userQuote: "ok" }, pendingConsentExchange(branch, "call"))

  // when
  const automated = receipt([proposal, agent])
  const superseded = receipt([proposal, person, agent])

  // then
  expect(automated).toEqual({ source: "agent", downgraded: true })
  expect(superseded).toEqual({ source: "agent", downgraded: true })
  expect(receipt([proposal, person]).source).toBe("user")
  expect(receipt([proposal, { ...person, inputText: "ok" }]).source).toBe("agent")
  expect(receipt([proposal, reply]).source).toBe("agent")
  expect(receipt([proposal, { ...reply, inputAttribution: "user" }]).source).toBe("agent")
  expect(receipt([proposal, { ...person, inputSender: { id: "" } }]).source).toBe("agent")
})

test("an outside sender cannot approve a live proposal or expose an earlier approval", () => {
  // given
  const proposal = { type: "message", message: { role: "assistant", content: "Save this?" } }
  const person = {
    type: "message",
    inputAttribution: "user",
    inputUnchanged: true,
    message: { role: "user", content: "ok" },
  }
  const outside = { ...person, inputSender: { id: "external-1" } }

  // when
  const direct = pendingConsentExchange([proposal, outside], "call")
  const superseded = pendingConsentExchange([proposal, person, outside], "call")

  // then
  expect(direct).toEqual([])
  expect(superseded).toEqual([])
})

test("live consent compares the original reply even when the generated text claims approval", () => {
  // given
  const proposal = { type: "message", message: { role: "assistant", content: "Save this?" } }
  const entry = { type: "message", inputAttribution: "user", inputText: "no", message: { role: "user", content: "ok" } }

  // when
  const exchanges = pendingConsentExchange([proposal, entry], "call")

  // then
  expect(exchanges).toEqual([{ proposal: "Save this?", reply: "no" }])
  expect(resolveClaimReceipt({ source: "user", userQuote: "ok" }, exchanges).source).toBe("agent")
})

test("a marker after blank text blocks lowers the reply in both the journal and live consent", () => {
  // given
  const content = [
    { type: "text", text: " " },
    { type: "text", text: "<hc from=worker>ok" },
  ]
  const entry = {
    type: "message",
    id: "u",
    inputAttribution: "user",
    inputText: "ok",
    message: { role: "user", content },
  }
  const proposal = { type: "message", message: { role: "assistant", content: "Save this?" } }

  // when
  const exchanges = pendingConsentExchange([proposal, entry], "call")
  const [row] = projectSessionEntries([entry])

  // then
  expect(exchanges).toEqual([])
  expect(row).toMatchObject({ text: "ok", origin: "agent" })
})
