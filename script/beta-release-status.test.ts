/// <reference types="bun-types" />

import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { type BetaJobResults, decideBetaReleaseStatus } from "./beta-release-status.mjs"

const cli = fileURLToPath(new URL("./beta-release-status.mjs", import.meta.url))

const GREEN: BetaJobResults = {
  release: "success",
  "publish-wrapper": "success",
  "post-publish-verify": "success",
  "installer-mirror-assets": "success",
  "installer-mirror": "success",
  "installer-mirror-beta": "skipped",
}

// The tagged child 49729054725 (v5.1.133, #16975): publish-platform failed at windows-x64, so every job beta-alert
// needs was skipped; its parent 49721946096 and the trigger 49721898389 both ended green.
const V5133: BetaJobResults = {
  release: "skipped",
  "publish-wrapper": "skipped",
  "post-publish-verify": "skipped",
  "installer-mirror-assets": "skipped",
  "installer-mirror": "skipped",
  "installer-mirror-beta": "skipped",
}

describe("decideBetaReleaseStatus (#16984)", () => {
  test("#given the publish run landed every package #then the dev commit reads success with the version", () => {
    expect(decideBetaReleaseStatus({ child: true, version: "5.1.134", results: GREEN })).toEqual({
      outcome: "success",
      state: "success",
      description: "v5.1.134 beta published on npm",
    })
  })

  test("#given the v5.1.133 child whose platform publish failed #then the dev commit reads failure, not green", () => {
    expect(decideBetaReleaseStatus({ child: true, version: "5.1.133", results: V5133 })).toEqual({
      outcome: "failure",
      state: "failure",
      description: "v5.1.133 beta did not publish: release skipped",
    })
  })

  test.each(["installer-mirror-assets", "installer-mirror", "installer-mirror-beta"] as const)(
    "#given %s failed after the packages went out #then the beta is reported failed by that job",
    (name) => {
      const decision = decideBetaReleaseStatus({
        child: true,
        version: "5.1.134",
        results: { ...GREEN, [name]: "failure" },
      })
      expect(decision.state).toBe("failure")
      expect(decision.description).toBe(`v5.1.134 beta did not publish: ${name} failure`)
    },
  )

  test("#given the publish run was cancelled #then the status is error, which the alert still counts as red", () => {
    const results = { ...V5133, release: "cancelled" as const }
    expect(decideBetaReleaseStatus({ child: true, version: "5.1.134", results })).toEqual({
      outcome: "failure",
      state: "error",
      description: "v5.1.134 beta release was cancelled (release cancelled)",
    })
  })

  test("#given the publish run was cancelled at publish-wrapper after release was skipped #then the status names publish-wrapper", () => {
    const results = { ...V5133, "publish-wrapper": "cancelled" as const }
    expect(decideBetaReleaseStatus({ child: true, version: "5.1.134", results })).toEqual({
      outcome: "failure",
      state: "error",
      description: "v5.1.134 beta release was cancelled (publish-wrapper cancelled)",
    })
  })

  test("#given a skipped job before the one that failed #then the status names the failed job", () => {
    const results = { ...V5133, "post-publish-verify": "failure" as const }
    const decision = decideBetaReleaseStatus({ child: true, version: "5.1.134", results })
    expect(decision.state).toBe("failure")
    expect(decision.description).toBe("v5.1.134 beta did not publish: post-publish-verify failure")
  })

  test("#given the parent release was cancelled before dispatching its publish run #then the dev commit reads error", () => {
    expect(decideBetaReleaseStatus({ child: false, cancelled: true, version: "", results: V5133 })).toEqual({
      outcome: "failure",
      state: "error",
      description: "The beta release was cancelled before its publish run started",
    })
  })

  test("#given the parent release failed before dispatching its publish run #then the dev commit reads failure", () => {
    expect(decideBetaReleaseStatus({ child: false, version: "", results: V5133 })).toEqual({
      outcome: "failure",
      state: "failure",
      description: "The beta release failed before its publish run started",
    })
  })
})

describe("beta-release-status CLI", () => {
  const env = (results: BetaJobResults) => ({
    PATH: process.env.PATH ?? "",
    CHILD: "true",
    VERSION: "5.1.133",
    RELEASE_RESULT: results.release,
    WRAPPER_RESULT: results["publish-wrapper"],
    VERIFY_RESULT: results["post-publish-verify"],
    ASSETS_RESULT: results["installer-mirror-assets"],
    INSTALLER_RESULT: results["installer-mirror"],
    CHANNEL_RESULT: results["installer-mirror-beta"],
  })

  test("#given the job results in the environment #then it prints the outcome, state and description as outputs", () => {
    const result = spawnSync("node", [cli], { env: env(V5133), encoding: "utf8", timeout: 10_000 })
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toBe(
      "outcome=failure\nstate=failure\ndescription=v5.1.133 beta did not publish: release skipped\n",
    )
  })

  test("#given a cancelled parent in the environment #then it prints error", () => {
    const result = spawnSync("node", [cli], {
      env: { ...env(V5133), CHILD: "false", CANCELLED: "true" },
      encoding: "utf8",
      timeout: 10_000,
    })
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toBe(
      "outcome=failure\nstate=error\ndescription=The beta release was cancelled before its publish run started\n",
    )
  })

  test("#given a result GitHub never reports #then it fails instead of guessing an outcome", () => {
    const result = spawnSync("node", [cli], {
      env: { ...env(GREEN), RELEASE_RESULT: "" },
      encoding: "utf8",
      timeout: 10_000,
    })
    expect(result.status).toBe(1)
    expect(result.stdout).toBe("")
    expect(result.stderr).toContain("::error::")
  })
})
