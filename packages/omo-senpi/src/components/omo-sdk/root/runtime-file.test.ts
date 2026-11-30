import { describe, expect, test } from "bun:test"

import { RUNTIME_STAMP } from "../runtime-stamp"
import { RUNTIME_FILE_MISMATCH, runtimeFileAccess } from "./runtime-file"

// The boundary every lazily loaded runtime file shares (root/runtime-file.ts): whatever an import answers, only a module
// object carrying this build's stamp reaches the row's own check. Anything else answers runtime_file_mismatch naming the
// stamp, and the row's check never runs. Pinned for the boundary itself, so each row that joins it inherits the answer.

const loadedAs = async (value: unknown) => {
  const seen: unknown[] = []
  const checked: unknown[] = []
  const [load] = runtimeFileAccess(
    "threads",
    "thread",
    async () => value as never,
    (exports) => {
      checked.push(exports)
      return { ok: true }
    },
    (error) => {
      seen.push(String(error))
      return false
    },
  )
  return { answer: await load(), seen, checked }
}

describe("a lazily loaded runtime file that is not a module object", () => {
  const notModules: Readonly<Record<string, unknown>> = {
    "a number": 42,
    "a string": "text",
    "an array": [],
    "an array carrying the stamp": Object.assign([], { RUNTIME_STAMP }),
    null: null,
    undefined: undefined,
    "an object without the stamp": { createThreadCore: () => undefined },
  }
  for (const [name, value] of Object.entries(notModules))
    test(`#given the import answers ${name} #then it is runtime_file_mismatch naming the stamp, and the row's check never runs`, async () => {
      const { answer, seen, checked } = await loadedAs(value)
      expect(answer).toMatchObject({
        kind: "error",
        error: { code: "internal_error", details: { reason: RUNTIME_FILE_MISMATCH, file: "threads" } },
      })
      expect(seen).toEqual([
        "Error: The thread runtime file does not match this root: its build stamp is not this root's.",
      ])
      expect(checked).toEqual([])
    })

  test("#given the import answers a module object carrying this build's stamp #then the row's check decides", async () => {
    const { answer, checked } = await loadedAs({ RUNTIME_STAMP, createThreadCore: () => undefined })
    expect({ answer, checks: checked.length }).toEqual({ answer: { ok: true }, checks: 1 })
  })
})
