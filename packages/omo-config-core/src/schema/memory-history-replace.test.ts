import { expect, test } from "bun:test"
import { OmoMemorySettingsLayerSchema, OmoMemorySettingsSchema } from "./memory"

test("memory.integrate_after_history_replace defaults on and a layer can turn it off (#15918)", () => {
  expect(OmoMemorySettingsSchema.parse({}).integrate_after_history_replace).toBe(true)
  const layer = OmoMemorySettingsLayerSchema.parse({ integrate_after_history_replace: false })
  expect(layer).toEqual({ integrate_after_history_replace: false })
  expect(OmoMemorySettingsSchema.parse(layer).integrate_after_history_replace).toBe(false)
  expect(OmoMemorySettingsLayerSchema.safeParse({ integrate_after_history_replace: "no" }).success).toBe(false)
})
