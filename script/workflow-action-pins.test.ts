/// <reference types="bun-types" />

import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"

const ROOT = join(import.meta.dir, "..")

// A tag can be moved to other code after review, a commit cannot (#12169). Local actions and workflows have no ref.
function unpinned(source: string): string[] {
  const found: string[] = []
  const walk = (node: unknown): void => {
    if (typeof node !== "object" || node === null) return
    for (const [key, value] of Object.entries(node)) {
      if (key === "uses" && typeof value === "string" && !value.startsWith("./")) {
        if (!/@(?:[0-9a-f]{40}|sha256:[0-9a-f]{64})$/.test(value)) found.push(value)
      } else walk(value)
    }
  }
  walk(Bun.YAML.parse(source))
  return found
}

test("every workflow and action, nested ones included, pins what it uses to a commit", () => {
  const listed = Bun.spawnSync(["git", "ls-files", "-z"], { cwd: ROOT }).stdout.toString().split("\0")
  const files = listed.filter((file) =>
    /(?:^|\/)\.github\/(?:workflows|actions)\/.*\.ya?ml$|(?:^|\/)action\.ya?ml$/.test(file),
  )
  expect(files).toContain(".github/workflows/ci.yml")
  expect(
    files.flatMap((file) => unpinned(readFileSync(join(ROOT, file), "utf8")).map((use) => `${file}: ${use}`)),
  ).toEqual([])
})

test("a tag, a branch and a short commit are not pins; a commit and a local path are fine", () => {
  const job = (use: string) => `jobs:\n  a:\n    steps:\n      - uses: ${use}\n`
  for (const use of ["actions/checkout@v7", "actions/checkout@main", "actions/checkout@3d3c42e", "actions/checkout"])
    expect(unpinned(job(use))).toEqual([use])
  for (const use of [`actions/cache/save@${"a".repeat(40)} # v6.1.0`, "./.github/actions/setup"])
    expect(unpinned(job(use))).toEqual([])
})
