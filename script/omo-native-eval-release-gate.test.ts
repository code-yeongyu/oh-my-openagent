import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"

const workflow = readFileSync(new URL("../.github/workflows/publish-platform.yml", import.meta.url), "utf8")

describe("standalone binary eval release gate", () => {
  test("#given the platform release workflow #when darwin-arm64 is freshly built and signed #then the signed binary runs the eval smoke before publish", () => {
    // given: darwin binaries are cross-compiled on Linux and signed on a hosted job (#16569); darwin-smoke runs them on a Mac.
    const smoke = workflow.slice(workflow.indexOf("  darwin-smoke:\n"), workflow.indexOf("  pack-platform:\n"))
    const pack = workflow.slice(workflow.indexOf("  pack-platform:\n"), workflow.indexOf("  publish:\n"))
    const publish = workflow.slice(workflow.indexOf("  publish:\n"))

    // when
    const stepIndex = smoke.indexOf("      - name: Smoke the signed darwin-arm64 release binary\n")
    const step = smoke.slice(stepIndex, smoke.indexOf("      - name: Write job summary\n", stepIndex))

    // then
    expect(smoke).toContain("    needs: [sign-darwin, sign-desktop-engine-darwin]\n")
    expect(stepIndex).toBeGreaterThan(-1)
    expect(step).toContain("BIN=.omo/release-binaries/omo-darwin-arm64")
    expect(step).toContain('bun script/qa/omo-native-eval-smoke.mjs --binary "$BIN"')
    expect(pack).toContain(
      "    needs: [shipped-runner-guard, sign-keychain-helper, operator-darwin, release-pool, build, build-darwin, smoke-linux-arm64, darwin-smoke, attest-darwin]\n",
    )
    expect(publish).toContain("    needs: [shipped-runner-guard, pack-platform, darwin-smoke, attest-darwin]\n")
  })
})
