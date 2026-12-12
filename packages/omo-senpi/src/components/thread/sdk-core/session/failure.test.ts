import { describe, expect, test } from "bun:test"
import { LocalApiError } from "@oh-my-opencode/device-service-core"
import { LookupFenceRefused } from "../../remote/ports"
import { readFailure, sessionFailure } from "./failure"

describe("#16300 sessionFailure maps known operational failures without leaking unexpected errors", () => {
  test("#given local RPC connection dropped before response #then host_unavailable with reason connection_closed", () => {
    const err = new Error("thread RPC connection closed before the response arrived")
    expect(sessionFailure(err, err.message, "call:1", undefined)).toMatchObject({
      kind: "error",
      error: { code: "host_unavailable", details: { reason: "connection_closed" } },
    })
  })

  test.each(["ECONNRESET", "ECONNREFUSED", "EPIPE"] as const)(
    "#given socket error %s #then host_unavailable with closed-vocabulary reason",
    (code) => {
      const err = Object.assign(new Error(`connect ${code} /secret/private/path.sock`), { code })
      const res = sessionFailure(err, err.message, "call:1", undefined)
      expect(res).toMatchObject({
        kind: "error",
        error: { code: "host_unavailable", details: { reason: code } },
      })
      expect(res.kind === "error" && res.error.message).not.toContain("/secret/private/path.sock")
    },
  )

  test("#given LookupFenceRefused #then host_unavailable with reason lookup_fence_timeout", () => {
    const err = new LookupFenceRefused()
    expect(sessionFailure(err, err.message, "call:1", undefined)).toMatchObject({
      kind: "error",
      error: { code: "host_unavailable", details: { reason: "lookup_fence_timeout", effect: "none" } },
    })
  })

  test.each([
    ["request_timeout", "host_unavailable"],
    ["closed", "host_unavailable"],
    ["peer_not_found", "host_unavailable"],
    ["sign_in_required", "host_unavailable"],
    ["host_not_answering", "overloaded"],
  ] as const)("#given LocalApiError %s #then typed %s with closed-vocabulary reason", (code, expected) => {
    const err = new LocalApiError(code, "internal path /private/token should not echo")
    const res = sessionFailure(err, err.message, "call:1", undefined)
    expect(res).toMatchObject({
      kind: "error",
      error: { code: expected, details: { reason: code } },
    })
    expect(res.kind === "error" && res.error.message).not.toContain("/private/token")
  })

  test("#given DOMException TimeoutError #then host_unavailable with reason timeout", () => {
    const err = new DOMException("The operation timed out.", "TimeoutError")
    expect(sessionFailure(err, err.message, "call:1", undefined)).toMatchObject({
      kind: "error",
      error: { code: "host_unavailable", details: { reason: "timeout" } },
    })
  })

  test("#given an unexpected arbitrary Error #then B8 fixed non-disclosing internal_error text is preserved", () => {
    const err = new Error("secret internal stack /Users/alice/.omo/token")
    const res = sessionFailure(err, err.message, "call:1", undefined)
    expect(res).toMatchObject({
      kind: "error",
      error: { code: "internal_error", message: "The thread operation failed unexpectedly." },
    })
    expect(res.kind === "error" && res.error.message).not.toContain("secret")
  })
})

test.each([
  ["host_overloaded", "overloaded"],
  ["host_unavailable", "host_unavailable"],
])("#16630 handshake %s is classified without disclosing the endpoint", (code, expected) => {
  const err = Object.assign(new Error(`${code}:/private/host.sock: refused`), { code })
  const result = sessionFailure(err, err.message, "call:1", undefined)
  expect(result).toMatchObject({ kind: "error", error: { code: expected, details: { reason: code } } })
  expect(JSON.stringify(result)).not.toContain("/private")
})

test("a read failure outside the RPC vocabulary discloses no exception text", () => {
  const result = readFailure(new Error("private detail"))
  expect(result).toMatchObject({ error: { code: "host_unavailable", details: { reason: "host_read_failed" } } })
  expect(JSON.stringify(result)).not.toContain("private detail")
})

test("a refused identity check keeps its approved sentence and a classified read reason", () => {
  const err = Object.assign(new Error("private endpoint"), {
    code: "host_identity_unproven",
    sessionText: "The host could not prove its identity.",
  })
  expect(readFailure(err)).toMatchObject({
    error: {
      code: "host_unavailable",
      message: "Thread operation failed: host_identity_unproven: The host could not prove its identity.",
      details: { reason: "identity_unproven" },
    },
  })
})
