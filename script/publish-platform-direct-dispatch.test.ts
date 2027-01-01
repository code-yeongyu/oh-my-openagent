import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { z } from "zod"
import { evaluate } from "../test-support/github-expression"

const { jobs } = z
  .object({ jobs: z.looseObject({ publish: z.looseObject({ if: z.string() }) }) })
  .parse(Bun.YAML.parse(readFileSync(new URL("../.github/workflows/publish-platform.yml", import.meta.url), "utf8")))
const github = { repository: "code-yeongyu/oh-my-openagent", event_name: "workflow_dispatch" }

describe("who may publish the platform packages", () => {
  test("#given a direct dispatch #then nothing is published, with or without dry_run", () => {
    for (const dry_run of [true, false])
      expect(
        evaluate(jobs.publish.if, { github, inputs: { version: "5.1.2", prepared_release_sha: "", dry_run } }),
      ).toBe(false)
  })

  test("#given publish.yml's call with a prepared release commit #then the packages are published", () => {
    expect(
      evaluate(jobs.publish.if, { github, inputs: { version: "5.1.2", prepared_release_sha: "a".repeat(40) } }),
    ).toBe(true)
  })
})
