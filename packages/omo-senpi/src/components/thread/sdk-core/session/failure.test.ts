import { describe, expect, test } from "bun:test"
import { LocalApiError } from "@oh-my-opencode/device-service-core"
import { LookupFenceRefused } from "../../remote/ports"
import { sessionFailure } from "./failure"

describe("#16300 sessionFailure maps known operational failures without leaking unexpected errors", () => {
  test("#given local RPC connection dropped before response #then device_unavailable with reason connection_closed", () => {
    const err = new Error("thread RPC connection closed before the response arrived")
    expect(sessionFailure(err, err.message, "call:1", undefined, undefined)).toMatchObject({
      kind: "error",
      error: { code: "device_unavailable", details: { reason: "connection_closed" } },
    })
  })

  test.each(["ECONNRESET", "ECONNREFUSED", "EPIPE"] as const)(
    "#given socket error %s #then device_unavailable with closed-vocabulary reason",
    (code) => {
      const err = Object.assign(new Error(`connect ${code} /secret/private/path.sock`), { code })
      const res = sessionFailure(err, err.message, "call:1", undefined, undefined)
      expect(res).toMatchObject({
        kind: "error",
        error: { code: "device_unavailable", details: { reason: code } },
      })
      expect(res.kind === "error" && res.error.message).not.toContain("/secret/private/path.sock")
    },
  )

  test("#given LookupFenceRefused #then device_unavailable with reason lookup_fence_timeout", () => {
    const err = new LookupFenceRefused()
    expect(sessionFailure(err, err.message, "call:1", undefined, undefined)).toMatchObject({
      kind: "error",
      error: { code: "device_unavailable", details: { reason: "lookup_fence_timeout", effect: "none" } },
    })
  })

  test.each([
    ["request_timeout", "device_unavailable"],
    ["closed", "device_unavailable"],
    ["peer_not_found", "device_unavailable"],
    ["sign_in_required", "device_unavailable"],
    ["host_not_answering", "overloaded"],
  ] as const)("#given LocalApiError %s #then typed %s with closed-vocabulary reason", (code, expected) => {
    const err = new LocalApiError(code, "internal path /private/token should not echo")
    const res = sessionFailure(err, err.message, "call:1", undefined, undefined)
    expect(res).toMatchObject({
      kind: "error",
      error: { code: expected, details: { reason: code } },
    })
    expect(res.kind === "error" && res.error.message).not.toContain("/private/token")
  })

  test("#given DOMException TimeoutError #then device_unavailable with reason timeout", () => {
    const err = new DOMException("The operation timed out.", "TimeoutError")
    expect(sessionFailure(err, err.message, "call:1", undefined, undefined)).toMatchObject({
      kind: "error",
      error: { code: "device_unavailable", details: { reason: "timeout" } },
    })
  })

  test("#given an unexpected arbitrary Error #then B8 fixed non-disclosing internal_error text is preserved", () => {
    const err = new Error("secret internal stack /Users/alice/.omo/token")
    const reported: unknown[] = []
    const res = sessionFailure(err, err.message, "call:1", undefined, (value) => {
      reported.push(value)
    })
    expect(res).toMatchObject({
      kind: "error",
      error: { code: "internal_error", message: "The thread operation failed unexpectedly." },
    })
    expect(res.kind === "error" && res.error.message).not.toContain("secret")
    // B8: the exception reaches only the surface's logger port.
    expect(reported).toEqual([err])
  })
})
