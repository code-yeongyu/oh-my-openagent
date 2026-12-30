/// <reference types="bun-types" />

import { expect, test } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"

const WORKFLOWS = new URL("../.github/workflows/", import.meta.url)

// Every job without its own permissions inherits the top block, so a write right there reaches jobs nobody reviewed for
// it; with no top block they get the repository default.
function grantsTooMuch(source: string): boolean {
  const top = (Bun.YAML.parse(source) as { permissions?: unknown }).permissions
  if (typeof top !== "object" || top === null) return true
  return Object.values(top).some((level) => level !== "read" && level !== "none")
}

test("every workflow names its top permissions, and none of them is a write right", () => {
  const files = readdirSync(WORKFLOWS).filter((name) => /\.ya?ml$/.test(name))
  expect(files).toContain("publish.yml")
  expect(files.filter((name) => grantsTooMuch(readFileSync(new URL(name, WORKFLOWS), "utf8")))).toEqual([])
})

test("a write right, read-all, write-all and a missing or empty block are refused", () => {
  for (const top of [
    "permissions:\n  contents: write",
    "permissions: write-all",
    "permissions: read-all",
    "permissions:",
    "name: x",
  ]) {
    expect(grantsTooMuch(`${top}\njobs: {}\n`)).toBe(true)
  }
  for (const top of ["permissions: {}", "permissions:\n  contents: read"])
    expect(grantsTooMuch(`${top}\njobs: {}\n`)).toBe(false)
})
