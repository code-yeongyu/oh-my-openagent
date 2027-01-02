import { describe, expect, test } from "bun:test"
import { LocalApiError } from "@oh-my-opencode/device-service-core"
import { THREAD_ERROR_CODES } from "../thread/errors"
import { engineCode, exitCodeOf, failureFromError, REMOTE_CODES, remoteFailure } from "./codes"

// The one code list and its mappings are a public contract (design v8-core r2, B1): callers branch on these names and
// the CLI maps them to exit codes, so a renamed, dropped or remapped code is a breaking change.

describe("the remote code list", () => {
  test("remote error codes are unique", () => {
    expect(new Set(REMOTE_CODES).size).toBe(REMOTE_CODES.length)
  })

  test("#given the thread taxonomy #then the list is it, names unchanged, plus exactly the new codes", () => {
    expect(REMOTE_CODES.slice(0, THREAD_ERROR_CODES.length)).toEqual([...THREAD_ERROR_CODES])
    // #12766 and #13927: the thread taxonomy gained chain_count_limit and gateway_schema_too_new, and #13469 turn_active, so the remote list carries all three; #14130 added delivered_unconfirmed.
    // The pair loop guard got its own truthful code (pair_loop_guard) in place of overloaded.
    // thread_create's first prompt that did not start is its own code (prompt_not_started).
    // #13426: cancelled and device_offline are already present in the thread prefix. #15221 row 25 added not_creator (a
    // close limited to the caller's own threads) and metadata_too_large (over 4 KB); #15211 added target_retired: a retired
    // thread takes no delivery.
    // #15689 added device_service_unavailable and signed_out: another device refused by its cause; both exit unavailable.
    // #14939 added not_applied, a control the holder acknowledged and did not apply.
    expect(THREAD_ERROR_CODES).toHaveLength(48)
    expect(exitCodeOf(remoteFailure("device_service_unavailable", "no service", "start it"))).toBe(3)
    expect(exitCodeOf(remoteFailure("signed_out", "signed out", "sign in"))).toBe(3)
    expect(exitCodeOf(remoteFailure("gateway_schema_too_new", "refused", "update omo"))).toBe(1)
    expect(REMOTE_CODES.slice(THREAD_ERROR_CODES.length)).toEqual([
      "open_failed",
      "timeout",
      "session_ended",
      "sender_not_allowed",
      "local_only",
      // #13414 W3, silent devices (#13406): who did not answer, and whether the call may have run.
      "host_not_answering",
      "no_transport",
      "undelivered",
      "transport_expired",
      "unconfirmed",
      "host_error",
    ])
  })

  test("#given a device that did not answer #then host_not_answering, not device_unavailable", () => {
    const failure = failureFromError(new LocalApiError("host_not_answering", "no answer"), false)
    expect(failure.code).toBe("host_not_answering")
  })
})

describe("the local API mapping", () => {
  test.each([
    ["handshake_timeout", "device_unavailable"],
    ["closed", "device_unavailable"],
    ["plan_required", "relay_requires_paid_plan"],
    ["session_not_found", "not_found"],
  ] as const)("#given %s #then it answers %s", (local, remote) => {
    expect(failureFromError(new LocalApiError(local, "x"), false).code).toBe(remote)
  })

  test("an offline refusal keeps its code and has a known outcome even for a command", () => {
    const failure = failureFromError(new LocalApiError("device_offline", "nothing queued"), true)
    expect(failure).toMatchObject({
      code: "device_offline",
      details: { local_api_code: "device_offline" },
    })
    expect(failure.uncertain).toBeUndefined()
    expect(exitCodeOf(failure)).toBe(3)
  })

  test("#given request_timeout #then a read is a plain timeout, a mutator or a command an uncertain one with its command id", () => {
    expect(failureFromError(new LocalApiError("request_timeout", "x"), false)).toMatchObject({ code: "timeout" })
    expect(failureFromError(new LocalApiError("request_timeout", "x"), false).uncertain).toBeUndefined()
    expect(failureFromError(new LocalApiError("request_timeout", "x"), true).uncertain).toBe(true)
    expect(failureFromError(new LocalApiError("request_timeout", "x", { command_id: "c-1" }), false)).toMatchObject({
      code: "timeout",
      uncertain: true,
      command_id: "c-1",
    })
  })

  test("#given a thrown error that is not the local API's #then it is device_unavailable, as data", () => {
    expect(failureFromError(new Error("socket hang up"), false)).toMatchObject({
      kind: "error",
      code: "device_unavailable",
    })
  })
})

describe("the engine mapping (R-05 restored)", () => {
  test("#given the engine's model and level codes #then they keep the model and thinking codes, never invalid_arguments", () => {
    expect(engineCode("model_unavailable").code).toBe("model_not_found")
    expect(engineCode("model_unavailable", ["anthropic/a", "openai/a"])).toEqual({
      code: "model_ambiguous",
      details: { candidates: ["anthropic/a", "openai/a"] },
    })
    expect(engineCode("invalid_level").code).toBe("thinking_level_unsupported")
  })

  test("#given an engine code that is already a remote code #then it keeps its name", () => {
    for (const code of ["not_found", "model_not_found", "turn_conflict", "not_resumable"] as const)
      expect(engineCode(code)).toEqual({ code })
  })

  test("#given a wire code that names an Object prototype member #then unsupported naming it, never the member", () => {
    for (const code of ["toString", "constructor", "__proto__", "hasOwnProperty"])
      expect(engineCode(code)).toEqual({ code: "unsupported", details: { engine_code: code } })
  })

  test("#given an engine code the remote list does not have #then unsupported naming it", () => {
    expect(engineCode("some_new_engine_code")).toEqual({
      code: "unsupported",
      details: { engine_code: "some_new_engine_code" },
    })
  })

  test("#given worktree_failed, not_running and handle_lost #then unsupported{worktree}, not_resumable and not_found{handle}", () => {
    expect(engineCode("worktree_failed")).toEqual({ code: "unsupported", details: { feature: "worktree" } })
    expect(engineCode("not_running").code).toBe("not_resumable")
    expect(engineCode("handle_lost")).toEqual({ code: "not_found", details: { kind: "handle" } })
  })
})

describe("exit codes", () => {
  test.each([
    ["device_unavailable", 3],
    ["relay_requires_paid_plan", 3],
    ["host_not_answering", 3],
    ["no_transport", 3],
    ["device_offline", 3],
    ["session_ended", 4],
    ["timeout", 124],
    ["cancelled", 130],
    ["not_found", 1],
  ] as const)("#given %s #then exit %i", (code, exit) => {
    expect(exitCodeOf(remoteFailure(code, "m", "n"))).toBe(exit)
  })

  test("#given no failure #then exit 0", () => {
    expect(exitCodeOf(undefined)).toBe(0)
  })
})
