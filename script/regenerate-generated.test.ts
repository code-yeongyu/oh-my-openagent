import { describe, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { generatedProducer, GENERATED_PRODUCERS } from "./ci-platform-bundles.mjs"
import { regenerateGenerated } from "./regenerate-generated.ts"

const repoRoot = join(import.meta.dir, "..")

describe("every committed generated artifact has a producer (N-Whys: stale generated artifacts on dev)", () => {
  test("#given every tracked generated path #when its producer is looked up #then each has a regenerate command or a stated reason it cannot be reproduced", () => {
    // given
    const tracked = execFileSync("git", ["ls-files"], { cwd: repoRoot, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
      .trim()
      .split("\n")

    // when
    const orphans = tracked.filter((path) => {
      const producer = generatedProducer(path)
      if (producer === null) return false
      return producer === undefined || (producer.regenerate === undefined && producer.unreproducible === undefined)
    })

    // then
    expect(orphans).toEqual([])
  })
})

describe("regenerateGenerated", () => {
  function fixtureRepo(): string {
    const root = mkdtempSync(join(tmpdir(), "regenerate-generated-"))
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" })
    git("init", "-q")
    writeFileSync(join(root, "source.txt"), "v2\n")
    writeFileSync(join(root, "out.generated.txt"), "v1\n")
    git("add", "-A")
    git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "init")
    return root
  }
  const producers = [
    {
      name: "fixture",
      outputs: [/^out\.generated\.txt$/],
      regenerate: ["sh", "-c", "cp source.txt out.generated.txt"],
    },
  ]

  test("#given an output that lags its source #when regenerated #then the run fails naming the stale path and the command that fixes it", () => {
    // given
    const root = fixtureRepo()
    try {
      // when
      const result = regenerateGenerated({ root, producers })

      // then
      expect(result.stale).toEqual([
        { path: "out.generated.txt", producer: "fixture", command: "sh -c cp source.txt out.generated.txt" },
      ])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("#given a current tree #when regenerated twice #then nothing is stale either time", () => {
    // given
    const root = fixtureRepo()
    try {
      writeFileSync(join(root, "out.generated.txt"), "v2\n")
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qam", "current"], {
        cwd: root,
      })

      // when
      const first = regenerateGenerated({ root, producers })
      const second = regenerateGenerated({ root, producers })

      // then
      expect(first.stale).toEqual([])
      expect(second.stale).toEqual([])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("#given a stale release-train-only output (#9903 set) #when a pull request is checked #then it is skipped, and a dev push still reports it", () => {
    // given
    const root = fixtureRepo()
    const releaseTrainOnly = producers.map((producer) => ({ ...producer, releaseTrainOnly: true }))
    try {
      // when
      const onPullRequest = regenerateGenerated({ root, producers: releaseTrainOnly, scope: "pr" })
      const onPush = regenerateGenerated({ root, producers: releaseTrainOnly, scope: "push" })

      // then
      expect(onPullRequest.stale).toEqual([])
      expect(onPush.stale.map(({ path }) => path)).toEqual(["out.generated.txt"])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("#given the repo's own producer table #when listed #then every entry names outputs and either a command or a reason", () => {
    for (const producer of GENERATED_PRODUCERS) {
      expect(producer.outputs.length).toBeGreaterThan(0)
      expect(producer.regenerate !== undefined || producer.unreproducible !== undefined).toBe(true)
    }
  })
})
