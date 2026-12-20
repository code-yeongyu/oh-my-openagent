#!/usr/bin/env node
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { writeRuntimeBuildGolden } from "./pin-bump-senpi.mjs"
const root = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim()
const version = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).devDependencies?.["@code-yeongyu/senpi"]
if (typeof version !== "string") throw new Error("package.json has no @code-yeongyu/senpi pin")
const result = writeRuntimeBuildGolden(root, version)
console.log(`runtime-build.json: ${version} / ${result.buildId}`)
