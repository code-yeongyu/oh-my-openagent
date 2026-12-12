import { readFileSync } from "node:fs"
import { join } from "node:path"

import { expect, test } from "vitest"

import { computerActionsParameters, computerParameters } from "../src/index.ts"

// Published tool-schema contract: the v3 tool publishes the imported v1 parameters except the removed code cell
// (#13634): `run` leaves the action enum and its `code`, `read_only` and `timeout` fields go. Nothing else moves.
const oracle = JSON.parse(
  readFileSync(join(import.meta.dirname, "fixtures", "published-parameters.fixture.json"), "utf8"),
)

test("computer publishes the v1 parameters without the run cell", () => {
  const { code: _code, read_only: _readOnly, timeout: _timeout, ...kept } = oracle.computer.properties
  const expected = {
    ...oracle.computer,
    properties: {
      ...kept,
      action: {
        ...kept.action,
        enum: ["call", "capabilities", "close"],
        description: "call: one desktop helper chain; capabilities: host report; close: end the session",
      },
    },
  }
  expect(JSON.parse(JSON.stringify(computerParameters))).toEqual(expected)
})

test("computer_actions publishes the v1 parameters unchanged", () => {
  expect(JSON.parse(JSON.stringify(computerActionsParameters))).toEqual(oracle.computer_actions)
})
