import { existsSync } from "node:fs"
import { dirname } from "node:path"

import { afterEach, expect, test } from "bun:test"

import { runCategoryChild } from "./__fixtures__/designated-child"
import { cleanupProjects } from "./__fixtures__/manager-fakes"
import { chainIds } from "./__fixtures__/model-chain-ids"
import type { ModelChainWorld } from "./__fixtures__/model-chain-world"

afterEach(cleanupProjects)

// Platform contract (#16736): the end-of-run temp check counts a world root left behind by a case that passed. On
// Windows the stopped host's files can still be listed when the root is removed, which Bun's recursive rm reported as
// success. A disposed world has stopped its engines and verified its root gone before dispose resolves.
test.each(["host", "process"] as const)(
  "#given a world whose %s engine wrote into its root #when it is disposed #then the root is gone once dispose resolves",
  async (kind) => {
    // given
    const { primary } = chainIds(kind)
    let adopted: ModelChainWorld | undefined
    let root: string
    try {
      const { world, record } = await runCategoryChild(
        { runner: kind, category: "deep", chain: [primary], scripts: { [primary]: ["complete"] } },
        (created) => {
          adopted = created
        },
      )
      root = dirname(dirname(world.settingsPath))
      expect(record.status).toBe("completed")
      expect(world.calls.map((call) => call.model)).toEqual([primary])
      expect(existsSync(world.engineSettingsPath(kind))).toBe(true)
    } finally {
      // when
      await adopted?.dispose()
    }

    // then
    expect(existsSync(root)).toBe(false)
  },
)
