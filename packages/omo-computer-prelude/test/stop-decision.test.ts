import { expect, test } from "vitest"

import type { ComputerEngine } from "../../omo-computer-sdk/src/index.ts"
import { kernels } from "../../omo-computer-sdk/test/cells.ts"
import { createComputerTools } from "../../omo-computer-tool/src/index.ts"

/** An engine that opened the app and could not see that anything happened. The app is there all the same. */
const engine: ComputerEngine = {
  backend: "fake",
  async request({ method }) {
    if (method !== "apps.get") throw new TypeError(`Unexpected ${method}`)
    return JSON.parse(`{
      "id": "app:1", "reused": false,
      "window": { "id": "101", "app": "Notes", "appKey": "notes" },
      "observation": { "generation": 1, "tree": "", "cuts": [] },
      "launch": {
        "effect": "suspected_noop", "evidence": [], "auditIds": ["1"],
        "disposition": { "delivery": "delivered_unverified", "retry": "unsafe" }
      }
    }`)
  },
}

const SOURCE = {
  JavaScript: `const app = await computer.getApp("Notes"); return app.receipt.report.effect`,
  Python: `print(computer.get_app("Notes").receipt["report"]["effect"], end="")`,
}

test.each(kernels)("%s returns an app the host did not stop at, whatever its launch report says", async (name, run) => {
  const { dispatch } = createComputerTools(engine)
  const stops: unknown[] = []
  const outcome = await run(
    "source",
    async (input) => {
      const receipt = await dispatch("cell", input)
      stops.push("stop" in receipt ? receipt.stop : receipt)
      return receipt
    },
    SOURCE[name],
  )
  expect({ stops, outcome }).toEqual({ stops: [null], outcome: "suspected_noop" })
})
