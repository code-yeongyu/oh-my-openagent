import { describe, expect, test } from "bun:test"
import { dirname, relative } from "node:path"

import { resolveOutputs } from "../../plugin/scripts/build-extension-outputs.mjs"
import { REQUIRED_PLUGIN_ARTIFACTS } from "./plugin-artifacts"

describe("REQUIRED_PLUGIN_ARTIFACTS", () => {
  test("#given the files the build writes into plugin/extensions #then the installer requires every one of them", () => {
    // given the build's own output table, so a new sidecar is covered without being listed here
    const outputs = resolveOutputs({})
    const pluginRoot = dirname(dirname(outputs.output))
    const extensionFiles = Object.values(outputs)
      .flatMap((value) => (typeof value === "string" ? [value] : Object.values(value)))
      .filter((path): path is string => typeof path === "string")
      .map((path) => relative(pluginRoot, path))
      .filter((path) => dirname(path) === "extensions")

    // then a payload missing any of them is refused at install, not when the feature first loads it
    expect(extensionFiles.filter((path) => !REQUIRED_PLUGIN_ARTIFACTS.includes(path))).toEqual([])
  })
})
