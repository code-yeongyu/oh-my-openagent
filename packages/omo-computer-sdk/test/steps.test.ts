import { readFileSync } from "node:fs"
import { expect, test } from "vitest"

import { MAX_SETTLE_MS } from "../src/steps.ts"

test("the longest settle is the engine's own", () => {
  const schema = new URL("../../../crates/omo-computer-core/schema/engine.schema.json", import.meta.url)
  const { quietMs, timeoutMs } = JSON.parse(readFileSync(schema, "utf8")).$defs.SettleOptions.properties
  expect([quietMs.maximum, timeoutMs.maximum]).toEqual([MAX_SETTLE_MS, MAX_SETTLE_MS])
})
