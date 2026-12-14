import { existsSync } from "node:fs"
import { dirname } from "node:path"

import { expect, test } from "bun:test"

import { createModelChainWorld } from "./__fixtures__/model-chain-world"

// Platform contract (#16736): the end-of-run temp check counts a world root left behind by a case that passed. On
// Windows the stopped host's files can still be listed when the root is removed, which Bun's recursive rm reported as
// success. A disposed world has stopped its engines and verified its root gone before dispose resolves.
test.each(["host", "process"] as const)(
  "#given a world whose %s engine wrote into its root #when it is disposed #then the root is gone once dispose resolves",
  async (kind) => {
    // given
    const world = await createModelChainWorld({})
    const root = dirname(dirname(world.settingsPath))
    await world.engineRunner(kind)
    expect(existsSync(world.engineSettingsPath(kind))).toBe(true)

    // when
    await world.dispose()

    // then
    expect(existsSync(root)).toBe(false)
  },
  60_000,
)
