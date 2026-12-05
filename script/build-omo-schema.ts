#!/usr/bin/env bun
import { createOmoJsonSchema } from "./build-omo-schema-document"

// Under dist/ (ignored): the committed assets/omo.schema.json is written only by the release stamp (#13256).
const SCHEMA_OUTPUT_PATH = "dist/omo.schema.json"

async function main() {
  console.log("Generating omo JSON Schema...")

  const finalSchema = createOmoJsonSchema()
  await Bun.write(SCHEMA_OUTPUT_PATH, JSON.stringify(finalSchema, null, 2))

  console.log(`✓ omo JSON Schema generated: ${SCHEMA_OUTPUT_PATH}`)
}

main()
