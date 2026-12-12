/// <reference types="bun-types" />

import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { removeTreeSync } from "../test-support/remove-tree"
import { hermeticBashEnv, POSIX_WORKFLOW_ONLY, runWorkflowBash } from "./fixtures/workflow-shell"

/**
 * Release contract: publish.yml's npm publish steps go through release_npm_publish, which retries a Sigstore
 * transparency-log failure with provenance kept and fails every other error at once (5.1.106, run 48747608358).
 */

const script = new URL("../.github/scripts/release-npm-publish.sh", import.meta.url).pathname
const workflow = readFileSync(new URL("../.github/workflows/publish.yml", import.meta.url), "utf8")

const TLOG_500 =
  "npm error code TLOG_CREATE_ENTRY_ERROR\\nnpm error error creating tlog entry - (500) unexpected result from transparency log"

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) removeTreeSync(root, { maxRetries: 10, retryDelay: 200 })
})

/** Runs release_npm_publish with an npm stub that answers each `npm publish` with the next scripted outcome. */
function publish(outcomes: readonly string[], registry = "") {
  const root = mkdtempSync(join(tmpdir(), "release-npm-publish-"))
  roots.push(root)
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "omo-ai", version: "5.1.106" }))
  writeFileSync(join(root, "outcomes"), outcomes.join("\n") + "\n")
  writeFileSync(join(root, "calls"), "")
  const step = join(root, "step.sh")
  writeFileSync(
    step,
    `npm() {
  case "$1" in
    publish)
      printf '%s\\n' "$*" >> calls
      outcome="$(sed -n "$(($(wc -l < calls)))p" outcomes)"
      [ "$outcome" = ok ] && return 0
      if [ "$outcome" = tlog ]; then printf '${TLOG_500}\\n' >&2; return 1; fi
      printf 'npm error code E403\\n' >&2; return 1 ;;
    view) printf '%s' "$REGISTRY" ;;
  esac
}
source "${script}"
release_npm_publish --ignore-scripts --access public --provenance --tag latest
`,
  )
  const result = runWorkflowBash(root, step, {
    cwd: root,
    encoding: "utf8",
    timeout: 20_000,
    env: hermeticBashEnv(join(root, "tmp"), { RELEASE_NPM_PUBLISH_RETRY_DELAYS: "0 0", REGISTRY: registry }),
  })
  const calls = readFileSync(join(root, "calls"), "utf8").split("\n").filter(Boolean)
  return { status: result.status ?? -1, calls, text: `${result.stdout}${result.stderr}` }
}

describe("publish.yml npm publish steps", () => {
  test("#then every npm publish in publish.yml goes through release_npm_publish", () => {
    const direct = workflow.split("\n").filter((line) => /^\s+(run: )?npm publish\b/.test(line))
    expect(direct).toEqual([])
    expect(workflow.match(/release_npm_publish /g)?.length ?? 0).toBeGreaterThanOrEqual(4)
  })
})

describe.skipIf(POSIX_WORKFLOW_ONLY)("release_npm_publish", () => {
  test("#given npm publishes #when publishing #then it publishes once", () => {
    const result = publish(["ok"])
    expect(result.status, result.text).toBe(0)
    expect(result.calls).toHaveLength(1)
  })

  test("#given the transparency log fails twice #when publishing #then the third attempt publishes with provenance", () => {
    const result = publish(["tlog", "tlog", "ok"])
    expect(result.status, result.text).toBe(0)
    expect(result.calls).toHaveLength(3)
    for (const call of result.calls) expect(call).toContain("--provenance")
  })

  test("#given the transparency log keeps failing #when the retries run out #then it fails", () => {
    const result = publish(["tlog", "tlog", "tlog"])
    expect(result.status).not.toBe(0)
    expect(result.calls).toHaveLength(3)
  })

  test("#given an error that is not the transparency log #when publishing #then it fails without a retry", () => {
    const result = publish(["denied", "ok"])
    expect(result.status).not.toBe(0)
    expect(result.calls).toHaveLength(1)
  })

  test("#given the registry already serves the version after an error #when publishing #then it counts as published", () => {
    const result = publish(["tlog", "ok"], "5.1.106")
    expect(result.status, result.text).toBe(0)
    expect(result.calls).toHaveLength(1)
  })
})
