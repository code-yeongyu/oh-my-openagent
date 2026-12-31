import { expect, test } from "bun:test"
import { resolveClaimReceipt } from "@oh-my-opencode/memory-core"

import { pendingConsentExchange } from "./consent-exchange"
import { projectSessionEntries } from "./journal-wiring"

const proposal = { type: "message", message: { role: "assistant", content: "Save this?" } }
const unmarked = { type: "message", message: { role: "user", content: "ok" } }
const person = { ...unmarked, inputAttribution: "user", inputUnchanged: true }

test("an agent reply cannot grant consent or expose a previous approval", () => {
  // given
  const agent = { ...unmarked, inputAttribution: "agent" }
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
  expect(receipt([proposal, unmarked]).source).toBe("agent")
  expect(receipt([proposal, { ...unmarked, inputAttribution: "user" }]).source).toBe("agent")
  expect(receipt([proposal, { ...person, inputSender: { id: "" } }]).source).toBe("agent")
})

test("a sibling tool result after the calling assistant does not hide consent", () => {
  // given
  const content = ["sibling", "memory"].map((id) => ({ type: "toolCall", id }))
  const call = { type: "message", message: { role: "assistant", content } }
  const result = { type: "message", message: { role: "toolResult", toolCallId: "sibling", content: "done" } }

  // when
  const branch = [proposal, person, call, result]
  const exchanges = pendingConsentExchange(branch, "memory")

  // then
  expect(exchanges).toEqual([{ proposal: "Save this?", reply: "ok" }])
  expect(pendingConsentExchange(branch, "other")).toEqual([])
  expect(pendingConsentExchange([proposal, result, person, call], "memory")).toEqual([])
})

test("an outside sender cannot approve a live proposal or expose an earlier approval", () => {
  // given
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
  const entry = { ...unmarked, inputAttribution: "user", inputText: "no" }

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

  // when
  const exchanges = pendingConsentExchange([proposal, entry], "call")
  const [row] = projectSessionEntries([entry])

  // then
  expect(exchanges).toEqual([])
  expect(row).toMatchObject({ text: "ok", origin: "agent" })
})

test("unchanged input preserves all text blocks and an empty original cannot approve", () => {
  // given
  const content = [
    { type: "text", text: " " },
    { type: "image", data: "" },
    { type: "text", text: "ok" },
    { type: "text", text: "" },
  ]
  const typed = { type: "message", id: "u", inputAttribution: "user" }
  const unchanged = { ...typed, inputUnchanged: true, message: { role: "user", content } }
  const empty = { ...typed, inputText: "", message: { role: "user", content: "ok" } }

  // when
  const [row] = projectSessionEntries([unchanged])
  const exchanges = pendingConsentExchange([proposal, unchanged], "call")

  // then
  expect(row).toMatchObject({ origin: "person", text: " \nok\n" })
  expect(exchanges).toEqual([{ proposal: "Save this?", reply: " \nok\n" }])
  expect(projectSessionEntries([empty])[0]).toMatchObject({ origin: "person", text: "" })
  for (const reply of [unchanged, empty]) {
    const candidates = pendingConsentExchange([proposal, reply], "call")
    expect(resolveClaimReceipt({ source: "user", userQuote: "ok" }, candidates).source).toBe("agent")
  }
})
