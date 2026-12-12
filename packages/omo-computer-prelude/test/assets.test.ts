import { readFileSync } from "node:fs"
import { join } from "node:path"

import { classifyCallChain } from "@oh-my-opencode/omo-computer-protocol"
import { expect, test } from "vitest"

import { renderAssets } from "../scripts/generate-assets.ts"
import { computerPreludeAssets } from "../src/index.ts"

// Generated-file contract: the committed assets are exactly what the generator renders from the prelude
// templates and the engine method table, so a method-table change cannot ship without regenerating.
test("the committed assets match a fresh render", () => {
  expect(readFileSync(join(import.meta.dirname, "..", "src", "assets.generated.ts"), "utf8")).toBe(renderAssets())
})

test("every generated helper is a model-callable method the call chain admits", () => {
  for (const method of computerPreludeAssets.helpers)
    expect(classifyCallChain([{ method }]), method).toMatchObject({ kind: "tier" })
})
