import { describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

// Public API contract of the shipped bundle: eval cells import it from `${OMO_SDK_ROOT}/sdk.js`, which the plugin
// manifest also maps as `#omo-sdk`.
describe("omo SDK bundle", () => {
  test("#given the committed bundle #when imported through the plugin import map #then createOmoSdk answers typed reads", async () => {
    const sdk = await import("#omo-sdk")
    expect(Object.keys(sdk).sort()).toEqual(["SDK_VERSION", "createOmoSdk", "sshTarget"])
    expect(sdk.SDK_VERSION).not.toBe("dev")
    const home = mkdtempSync(join(tmpdir(), "omo-sdk-bundle-"))
    const omo = sdk.createOmoSdk({ env: { HOME: home }, cwd: home, home })
    expect((await omo.config.status()).kind).toBe("ok")
    await omo.dispose()
    rmSync(home, { recursive: true, force: true })
  })
})
