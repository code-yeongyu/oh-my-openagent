import { readdirSync, readFileSync, statSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import { expect, test } from "vitest"

const PACKAGES = join(dirname(fileURLToPath(import.meta.url)), "..", "..")
const V3_PACKAGES = ["omo-computer-sdk", "omo-computer-prelude", "omo-computer-tool", "omo-computer-protocol"]
const FORBIDDEN = /node:vm|runComputerCode|action: "run"|computer\.run\b|quickjs/i

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    return statSync(path).isDirectory() ? sources(path) : [path]
  })
}

// Architecture contract (#13633, #13634): computer use is eval-callable functions only; no package of the v3 tree
// may carry a code-string executor, a vm path or a QuickJS sandbox.
test("no v3 package source carries a code-execution cell", () => {
  const hits = V3_PACKAGES.flatMap((name) => sources(join(PACKAGES, name, "src"))).flatMap((path) =>
    readFileSync(path, "utf8")
      .split("\n")
      .flatMap((line, index) => (FORBIDDEN.test(line) ? [`${path}:${index + 1}: ${line.trim()}`] : [])),
  )
  expect(hits).toEqual([])
})
