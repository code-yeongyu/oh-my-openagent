import { describe, expect, test } from "bun:test"
import { HELD_CODES } from "../omo-sdk/contract/codes"
import { deviceOperationError } from "../remote/bunshin-ts/bunshin-ts-errors"
import { engineCode } from "../remote/codes"
import { replayRefusal } from "./refusal-texts"
import { THREAD_ERROR_CODES, THREAD_OPERATION_ERROR_CODES, isThreadErrorCode, type ThreadErrorCode } from "./index"

describe("thread operation errors", () => {
  test("#given the SDK compatibility list #then the active thread codes exclude only its non-producers", () => {
    const active = new Set<ThreadErrorCode>(THREAD_OPERATION_ERROR_CODES)
    for (const code of THREAD_ERROR_CODES) {
      expect(active.has(code)).toBe(HELD_CODES[code]?.because !== "no-producer")
    }
  })

  test("#given a dropped device connection #then its wire code survives the remote mapping and thread replay", () => {
    const lost = deviceOperationError(Object.assign(new Error("closed"), { code: "closed" }), "shell", "peer")
    const { code } = engineCode(lost.code)
    expect(code).toBe("transport_closed")
    if (!isThreadErrorCode(code)) throw new Error("device error lost its thread wire code")
    expect(replayRefusal(code, undefined, {}, lost.details)).toMatchObject({ code, details: lost.details })
    expect(THREAD_OPERATION_ERROR_CODES).not.toContain(code)
  })
})
