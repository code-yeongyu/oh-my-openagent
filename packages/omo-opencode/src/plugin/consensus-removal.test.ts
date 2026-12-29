import { describe, expect, test } from "bun:test"

import { createOhMyOpenCodeJsonSchema } from "../../../../script/build-schema-document"
import { OhMyOpenCodeConfigSchema } from "../config"

describe("#given PR 4703 consensus removal", () => {
  test("#when the generated schema is inspected #then consensus is not exposed to users", () => {
    // given: the generator's output; the committed assets/ copy describes the last release (#13256)
    const schemaContent = JSON.stringify(createOhMyOpenCodeJsonSchema())

    // when
    const exposesConsensusConfig = schemaContent.includes('"consensus"')

    // then
    expect(exposesConsensusConfig).toBe(false)
  })

  test("#when the root config schema is inspected #then consensus is not configurable", () => {
    // given
    const shapeKeys = Object.keys(OhMyOpenCodeConfigSchema.shape)

    // when
    const hasConsensusConfig = shapeKeys.includes("consensus")

    // then
    expect(hasConsensusConfig).toBe(false)
  })
})
