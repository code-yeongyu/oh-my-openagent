import { describe, expect, test } from "bun:test"

import { nativeArgvInventory } from "./native-inventory"
import { reachableModules } from "./reachable"
import { REPO_ROOT } from "./registry"

describe("native argv inventory at the SDK boundary", () => {
  test("#given a CLI calling the SDK root #then argv inventory ends there while capability reachability still follows the core", () => {
    const entry = ["packages/omo-native/remote-endpoints.ts"]

    expect(reachableModules(REPO_ROOT, entry)).toContain(
      "packages/omo-senpi/src/components/omo-sdk/device-service/endpoints.ts",
    )
    const argv = nativeArgvInventory(REPO_ROOT, entry)
    expect(argv.some((finding) => finding.token === "--force")).toBe(true)
    expect(argv.some((finding) => finding.file.startsWith("packages/omo-senpi/"))).toBe(false)
  })
})
