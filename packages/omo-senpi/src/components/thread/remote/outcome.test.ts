import { describe, expect, test } from "bun:test"
import { outcomeFailure } from "./outcome"

describe("outcomeFailure for a session the other device no longer runs", () => {
  for (const reason of ["unknown_session", "session_not_found", "route_unlisted"]) {
    test(`#given a command refused ${reason} #when it is explained #then it is not_resumable`, () => {
      const failure = outcomeFailure({ kind: "refused", reason }, "b")
      expect(failure.error.code).toBe("not_resumable")
      expect(failure.error.details).toEqual({ device: "b", reason })
    })
  }

  // #14320: a busy target whose turn changed is never reported as an unsupported device.
  for (const reason of ["turn_conflict", "not_steerable"] as const) {
    test(`#given a command refused ${reason} #when it is explained #then it is ${reason}, not unsupported`, () => {
      const failure = outcomeFailure({ kind: "refused", reason }, "b")
      expect(failure.error.code).toBe(reason)
      expect(failure.error.details).toEqual({ device: "b", reason })
    })
  }

  // #15887: only a reason that names an older build there carries the update remedy; any other is that device's refusal.
  for (const reason of ["method_unclassified", "unknown_type", "unsupported"]) {
    test(`#given a refusal ${reason} that names an older build #when it is explained #then it is unsupported with the update remedy`, () => {
      const failure = outcomeFailure({ kind: "refused", reason }, "b")
      expect(failure.error.code).toBe("unsupported")
      expect(failure.error.details).toEqual({ device: "b", reason, remedy: "update_omo" })
    })
  }

  test("#given a refusal reason this device does not know #when it is explained #then it names the reason with no update remedy", () => {
    const failure = outcomeFailure({ kind: "refused", reason: "admission_paused" }, "b")
    expect(failure.error.code).toBe("unsupported")
    expect(failure.error.details).toEqual({ device: "b", reason: "admission_paused" })
  })
})

// #15093: one rule per reason. A reason that says a record's answer was lost after it left (the device service's
// uncertain vocabulary, delivered_unconfirmed, reply_lost) cannot prove the record changed nothing, so its answer never
// says it did (`effect: "unknown"`); only a refusal given before anything reached the device says so (`effect: "none"`).
describe("outcomeFailure classifies each lost-answer reason one way (#15093)", () => {
  for (const reason of ["request_gone", "delivered_unconfirmed", "reply_lost", "no_receipt", "transport_expired"]) {
    test(`#given a read refused ${reason} (its answer was lost after it left) #when it is explained #then device_unavailable with an unknown effect`, () => {
      const failure = outcomeFailure({ kind: "refused", reason }, "b")
      expect(failure.error.code).toBe("device_unavailable")
      expect(failure.error.details).toEqual({ device: "b", reason, effect: "unknown" })
    })
  }

  for (const reason of ["attach_failed", "peer_not_found"]) {
    test(`#given a command refused ${reason} before it reached the device #when it is explained #then device_unavailable with no effect`, () => {
      const failure = outcomeFailure({ kind: "refused", reason }, "b")
      expect(failure.error.code).toBe("device_unavailable")
      expect(failure.error.details).toEqual({ device: "b", reason, effect: "none" })
    })
  }

  // #14938: the device service answers host_not_answering only for a device attached to the relay whose host did not
  // answer within the service's bound (a detached device is host_detached). That device is alive and busy, not gone.
  test("#given a command refused host_not_answering #when it is explained #then it is overloaded, a busy device with no effect and a retry delay, never device_unavailable", () => {
    const failure = outcomeFailure({ kind: "refused", reason: "host_not_answering" }, "b")
    expect(failure.error.code).toBe("overloaded")
    expect(failure.error.details).toEqual({
      device: "b",
      reason: "host_not_answering",
      state: "busy",
      effect: "none",
      retry_after_ms: 30_000,
    })
  })
})

// #14358: an engine_capability_missing refusal that names a cause that passes on its own (an attach the device does not
// count even after this device re-attached, no omo engine up there) is a retry, never an "update omo" unsupported device.
describe("outcomeFailure for engine_capability_missing with a named cause", () => {
  for (const cause of ["attach_required", "daemon_unavailable"]) {
    test(`#given a refusal naming ${cause} #when it is explained #then it is device_unavailable naming that cause`, () => {
      const failure = outcomeFailure({ kind: "refused", reason: "engine_capability_missing", detail: cause }, "b")
      expect(failure.error.code).toBe("device_unavailable")
      expect(failure.error.details).toEqual({ device: "b", reason: "engine_capability_missing", cause })
    })
  }

  test("#given a refusal naming no cause #when it is explained #then it stays unsupported with the update remedy", () => {
    expect(outcomeFailure({ kind: "refused", reason: "engine_capability_missing" }, "b").error).toMatchObject({
      code: "unsupported",
      details: { remedy: "update_omo" },
    })
  })
})
