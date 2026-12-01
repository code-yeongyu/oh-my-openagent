import { describe, expect, test } from "bun:test"
import type { Static } from "typebox"

import type * as Inputs from "./param-types"
import type { threadToolParamSchemas } from "./params"
import type { ThreadUnloadParams } from "./unload-params"
import type { PermissionPreset } from "./permission-presets"

// Exact two-way type equality: optional, readonly and literal differences all make it false, unlike mutual
// assignability. A pin that is false makes its `true` row a type error, so drift fails the package typecheck.
type Exact<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false

type Schemas = typeof threadToolParamSchemas

const pins: [
  Exact<Inputs.ThreadCreateInput, Static<Schemas["thread_create"]>>,
  Exact<Inputs.ThreadListInput, Static<Schemas["thread_list"]>>,
  Exact<Inputs.ThreadReadInput, Static<Schemas["thread_read"]>>,
  Exact<Inputs.ThreadSendInput, Static<Schemas["thread_send"]>>,
  Exact<Inputs.ThreadInterruptInput, Static<Schemas["thread_interrupt"]>>,
  Exact<Inputs.ThreadRetractInput, Static<Schemas["thread_retract"]>>,
  Exact<Inputs.ThreadCloseInput, Static<Schemas["thread_close"]>>,
  Exact<Inputs.ThreadHandoffInput, Static<Schemas["thread_handoff"]>>,
  Exact<Inputs.ThreadRenameInput, Static<Schemas["thread_rename"]>>,
  Exact<Inputs.ThreadSetModelInput, Static<Schemas["thread_set_model"]>>,
  Exact<Inputs.ThreadSetReasoningInput, Static<Schemas["thread_set_reasoning"]>>,
  Exact<Inputs.ThreadArchiveInput, Static<Schemas["thread_archive"]>>,
  Exact<Inputs.HarnessesInput, Static<Schemas["harnesses"]>>,
  Exact<Inputs.DevicesInput, Static<Schemas["devices"]>>,
  Exact<Inputs.ModelsInput, Static<Schemas["models"]>>,
  Exact<Inputs.ThreadToolName, keyof Schemas>,
  Exact<Inputs.ThreadUnloadInput, Static<typeof ThreadUnloadParams>>,
] = [true, true, true, true, true, true, true, true, true, true, true, true, true, true, true, true, true]

/** thread_create's preset is exactly senpi's modes as PERMISSION_PRESETS lists them; a mapped union read as never (#15765). */
const presetPin: Exact<NonNullable<Static<Schemas["thread_create"]>["permission_preset"]>, PermissionPreset> = true

describe("the thread tools' plain input types", () => {
  test("#given each tool's schema #when its plain input type is compared with the schema's static type #then they are exactly equal", () => {
    expect(pins.every((row) => row)).toBe(true)
  })

  test("#given thread_create's permission_preset schema #when its static type is compared with PERMISSION_PRESETS #then it is exactly the six modes", () => {
    expect(presetPin).toBe(true)
  })
})
