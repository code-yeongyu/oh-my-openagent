import { expect, test } from "bun:test"
import { knownValueList } from "./otlp-value-list"
import { projectOtlpEvent } from "./otlp-projection"

test("#given a provider list #when projected #then only shipped kinds leave, once each", () => {
  expect(knownValueList("omo.providers", "openai,anthropic,openai")).toBe("openai,anthropic")
  expect(knownValueList("omo.providers", "openai,my-private-gateway")).toBe("openai")
  expect(knownValueList("omo.providers", "my-private-gateway")).toBeUndefined()
})

test("#given account counts #then kind:count pairs with exact or capped counts pass and nothing else does", () => {
  expect(knownValueList("omo.connected_account_count", "openai:2,custom:10_plus")).toBe("openai:2,custom:10_plus")
  for (const raw of [
    "openai",
    "openai:-1",
    "openai:2:3",
    "openai:1e9",
    "openai'; DROP TABLE x;--:1",
    "/home/u/.config:1",
  ]) {
    expect(knownValueList("omo.connected_account_count", raw)).toBeUndefined()
  }
})

test("#given session_started with an unknown provider #when projected #then the wire list drops it and the attribute disappears when nothing is left", () => {
  const known = projectOtlpEvent("session_started", {
    providers: "openai,zz-unknown",
    connected_account_count: "zz-unknown:3",
  })
  expect(known["omo.providers"]).toBe("openai")
  expect(known).not.toHaveProperty("omo.connected_account_count")
})
