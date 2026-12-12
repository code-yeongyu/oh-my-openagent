#!/usr/bin/env bun
import { createOmoJsonSchema } from "./build-omo-schema-document"
import { createOhMyOpenCodeJsonSchema } from "./build-schema-document"

// The root build writes both schemas under dist/ (ignored). Only the release stamp passes `assets`: it writes the
// committed copies that the documented raw URL serves, so a pull request never regenerates them (#13256).
const outputDirectory = process.argv[2] ?? "dist"
const OMO_SCHEMA_OUTPUT_PATH = `${outputDirectory}/omo.schema.json`
const LEGACY_SCHEMA_OUTPUT_PATH = `${outputDirectory}/oh-my-opencode.schema.json`
// The npm package exports `./schema.json` from here, whatever the output directory.
const DIST_SCHEMA_OUTPUT_PATH = "dist/oh-my-opencode.schema.json"

async function main() {
  console.log("Generating JSON Schemas...")

  await Bun.write(OMO_SCHEMA_OUTPUT_PATH, JSON.stringify(createOmoJsonSchema(), null, 2))

  const legacySchema = createOhMyOpenCodeJsonSchema()
  await Bun.write(LEGACY_SCHEMA_OUTPUT_PATH, JSON.stringify(legacySchema, null, 2))
  await Bun.write(DIST_SCHEMA_OUTPUT_PATH, JSON.stringify(legacySchema, null, 2))

  console.log(`✓ JSON Schemas generated: ${OMO_SCHEMA_OUTPUT_PATH}, ${LEGACY_SCHEMA_OUTPUT_PATH}`)
}

main()
