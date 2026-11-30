/// <reference types="bun-types" />

// CI cost contract: a draft pull request cannot merge, so the ci:full-matrix label waits for ready_for_review instead of
// holding the account's shared hosted macOS/Windows slots on every draft push. The label is deferred, never refused.

import { describe, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { fileURLToPath } from "node:url"

const classifierPath = fileURLToPath(new URL("./ci-fast-path.mjs", import.meta.url))

function classify(draft: boolean | undefined): Record<string, unknown> {
  const args = [
    classifierPath,
    "--event",
    "pull_request",
    "--message",
    "",
    "--diff-available",
    "true",
    "--merge-parents",
    "2",
    "--labels",
    JSON.stringify(["ci:full-matrix"]),
    ...(draft === undefined ? [] : ["--draft", String(draft)]),
  ]
  const stdout = execFileSync("node", args, { encoding: "utf8", input: "packages/utils/src/windows-path.ts\0" })
  const parsed: unknown = JSON.parse(stdout)
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
    throw new Error("classifier output must be an object")
  return { ...parsed }
}

describe("#given a ci:full-matrix pull request with a platform path", () => {
  test("#then a draft defers the label: no macOS/Windows legs and no refusal", () => {
    const mode = classify(true)
    expect(mode["fullMatrix"]).toBe(false)
    expect(mode["labelDeferredForDraft"]).toBe(true)
    expect(mode["labelRefused"]).toBe(false)
  })

  test.each([false, undefined])("#then a ready pull request (draft=%p) runs the full matrix", (draft) => {
    const mode = classify(draft)
    expect(mode["fullMatrix"]).toBe(true)
    expect(mode["labelDeferredForDraft"]).toBe(false)
  })
})
