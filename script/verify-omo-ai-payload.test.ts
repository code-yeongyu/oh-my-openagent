/// <reference types="bun-types" />

import { describe, expect, setDefaultTimeout, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

/**
 * The verifier pins the runtime artifacts that omo-ai must ship. `plugin/runtime/dag/sdk.js` is
 * load-bearing: the mass-ulw skill imports it through OMO_DAG_SDK_ROOT, so a packaging change that
 * drops it must fail the gate instead of shipping a skill that documents a dead import.
 *
 * The verifier resolves its package directory from its own location, so the guard is exercised by
 * copying it into a throwaway repo skeleton whose packages/omo-native manifest declares exactly the
 * payload under test.
 */
const verifierSource = fileURLToPath(new URL("./verify-omo-ai-payload.mjs", import.meta.url))
const npmInvocationSource = fileURLToPath(new URL("./npm-invocation.mjs", import.meta.url))
const guardTimeoutMs = 120_000

setDefaultTimeout(guardTimeoutMs)

const PACKED_ARTIFACTS = [
  "bin/omo.js",
  "bin/lib/service-auth.generated.js",
  "plugin/package.json",
  "plugin/CHANGELOG.md",
  "plugin/extensions/omo.js",
  "plugin/extensions/gateway-store-worker.mjs",
  "plugin/extensions/omo-device-account.js",
  "plugin/extensions/omo-memory-sync-rpc.js",
  "plugin/extensions/omo-feedback.js",
  "plugin/skills-conditional/x-search/SKILL.md",
  "plugin/runtime/lsp-daemon/dist/cli.js",
  "plugin/runtime/ast-grep-mcp/cli.js",
  "plugin/runtime/dag/sdk.js",
  "plugin/runtime/agent-toolkit-sdk/sdk.js",
  "plugin/runtime/bunshin-ts/sdk.js",
  "plugin/runtime/thread-sdk/sdk.js",
  "plugin/runtime/omo-sdk/sdk.js",
  "plugin/runtime/omo-sdk/stamp.json",
  "plugin/runtime/category-coverage/index.js",
  "plugin/runtime/category-coverage/assets.generated.json",
  "plugin/runtime/task-config/index.js",
] as const

const CATEGORY_COVERAGE_BUNDLE = "plugin/runtime/category-coverage/index.js"
const CATEGORY_COVERAGE_ASSET = "plugin/runtime/category-coverage/assets.generated.json"
// The unminified read the 5.1.1 category-coverage bundle carries.
const BUNDLED_SIBLING_READ =
  'ASSETS_JSON_PATH=join3(dirname3(fileURLToPath2(import.meta.url)),"assets.generated.json");\n'
// The terser-minified shape of the same read in plugin/extensions/*.js.
const MINIFIED_SIBLING_READ = 'const a=t(i(o(import.meta.url)),"assets.generated.json");\n'

const PACKED_SKILL_COUNT = 23

const KEYCHAIN_HELPER = "bin/darwin/omo-keychain"

interface VerifierRun {
  readonly exitCode: number
  readonly output: string
}

// The SDK runtime files' stamp.json lists the chunks they share (#15857); a fixture without its own lists none.
const SDK_STAMP = "plugin/runtime/omo-sdk/stamp.json"
const SDK_CHUNK = "plugin/runtime/omo-sdk/chunk-abc123xy-AAAAAAAAAAAAAAAA.js"
const stampListing = (...chunks: string[]): string =>
  `${JSON.stringify({ stamp: "fixture", chunks: chunks.map((path) => path.split("/").at(-1)) })}\n`

function writeFixtureFile(packageDir: string, relativePath: string, content: string): void {
  const target = join(packageDir, relativePath)
  mkdirSync(join(target, ".."), { recursive: true })
  writeFileSync(target, content, "utf8")
}

function runVerifierOnPayload(
  payloadPaths: readonly string[],
  contents: Readonly<Record<string, string>> = {},
  options: { readonly args?: readonly string[]; readonly modes?: Readonly<Record<string, number>> } = {},
): VerifierRun {
  const fakeRepoRoot = mkdtempSync(join(tmpdir(), "omo-ai-payload-guard-"))
  try {
    mkdirSync(join(fakeRepoRoot, "script"), { recursive: true })
    copyFileSync(verifierSource, join(fakeRepoRoot, "script", "verify-omo-ai-payload.mjs"))
    copyFileSync(npmInvocationSource, join(fakeRepoRoot, "script", "npm-invocation.mjs"))

    const packageDir = join(fakeRepoRoot, "packages", "omo-native")
    mkdirSync(packageDir, { recursive: true })
    writeFileSync(
      join(packageDir, "package.json"),
      `${JSON.stringify(
        { name: "omo-ai-payload-guard-fixture", version: "0.0.0", private: false, files: ["bin", "plugin"] },
        null,
        2,
      )}\n`,
      "utf8",
    )
    for (const relativePath of payloadPaths) {
      writeFixtureFile(
        packageDir,
        relativePath,
        contents[relativePath] ?? (relativePath === SDK_STAMP ? stampListing() : "// fixture\n"),
      )
      const mode = options.modes?.[relativePath]
      if (mode !== undefined) chmodSync(join(packageDir, relativePath), mode)
    }

    const result = spawnSync(
      process.execPath,
      [join(fakeRepoRoot, "script", "verify-omo-ai-payload.mjs"), ...(options.args ?? [])],
      { cwd: fakeRepoRoot, encoding: "utf8", timeout: guardTimeoutMs },
    )
    return {
      exitCode: result.status ?? 1,
      output: `${result.stdout ?? ""}${result.stderr ?? ""}`,
    }
  } finally {
    rmSync(fakeRepoRoot, { recursive: true, force: true })
  }
}

function skillPaths(count: number): string[] {
  return Array.from({ length: count }, (_, index) => `plugin/skills/fixture-skill-${index}/SKILL.md`)
}

describe("omo-ai payload verifier", () => {
  test("#given a payload missing only the agent toolkit SDK #when verified #then it fails naming that artifact", () => {
    const run = runVerifierOnPayload([
      ...PACKED_ARTIFACTS.filter((path) => path !== "plugin/runtime/agent-toolkit-sdk/sdk.js"),
      ...skillPaths(PACKED_SKILL_COUNT),
    ])
    expect(run.exitCode).toBe(1)
    expect(run.output).toContain("missing artifact: plugin/runtime/agent-toolkit-sdk/sdk.js")
  })

  // bin/omo.js imports it for omo auth, sync, account and remote; it is a generated output (#9903), so a payload
  // packed from a checkout that skipped the build must fail here instead of shipping those commands broken.
  test("#given a payload missing only the generated service-auth module #when verified #then it fails naming that artifact", () => {
    const run = runVerifierOnPayload([
      ...PACKED_ARTIFACTS.filter((path) => path !== "bin/lib/service-auth.generated.js"),
      ...skillPaths(PACKED_SKILL_COUNT),
    ])
    expect(run.exitCode).toBe(1)
    expect(run.output).toContain("missing artifact: bin/lib/service-auth.generated.js")
  })

  test("#given a payload missing only the omo SDK #when verified #then it fails naming that artifact", () => {
    const run = runVerifierOnPayload([
      ...PACKED_ARTIFACTS.filter((path) => path !== "plugin/runtime/omo-sdk/sdk.js"),
      ...skillPaths(PACKED_SKILL_COUNT),
    ])
    expect(run.exitCode).toBe(1)
    expect(run.output).toContain("missing artifact: plugin/runtime/omo-sdk/sdk.js")
  })

  // #15857: a chunk the SDK runtime files import is named only in the packed stamp.json; each one must ship.
  test("#given a packed stamp.json listing a shared chunk #when the chunk is packed, absent, or empty #then only the packed chunk passes", () => {
    const payload = [...PACKED_ARTIFACTS, ...skillPaths(PACKED_SKILL_COUNT)]
    const listed = { [SDK_STAMP]: stampListing(SDK_CHUNK) }
    expect(runVerifierOnPayload([...payload, SDK_CHUNK], listed).exitCode).toBe(0)
    const absent = runVerifierOnPayload(payload, listed)
    expect(absent.output).toContain(`missing artifact: ${SDK_CHUNK}`)
    const empty = runVerifierOnPayload([...payload, SDK_CHUNK], { ...listed, [SDK_CHUNK]: "" })
    expect(empty.output).toContain(`empty artifact: ${SDK_CHUNK}`)
  })

  test("#given a payload whose thread SDK is packed empty #when verified #then it fails naming that artifact", () => {
    const run = runVerifierOnPayload([...PACKED_ARTIFACTS, ...skillPaths(PACKED_SKILL_COUNT)], {
      "plugin/runtime/thread-sdk/sdk.js": "",
    })
    expect(run.exitCode).toBe(1)
    expect(run.output).toContain("empty artifact: plugin/runtime/thread-sdk/sdk.js")
  })

  test("#given a payload missing only the device-account extension #when verified #then it fails naming that artifact", () => {
    const run = runVerifierOnPayload([
      ...PACKED_ARTIFACTS.filter((path) => path !== "plugin/extensions/omo-device-account.js"),
      ...skillPaths(PACKED_SKILL_COUNT),
    ])
    expect(run.exitCode).toBe(1)
    expect(run.output).toContain("missing artifact: plugin/extensions/omo-device-account.js")
  })

  describe("#given the release payload gate (--release) for the signed keychain helper", () => {
    const complete = [...PACKED_ARTIFACTS, ...skillPaths(PACKED_SKILL_COUNT)]

    test("#when the helper is absent #then it fails naming bin/darwin/omo-keychain", () => {
      const run = runVerifierOnPayload(complete, {}, { args: ["--release"] })
      expect(run.output).toContain(`missing artifact: ${KEYCHAIN_HELPER}`)
      expect(run.exitCode).toBe(1)
    })

    test.skipIf(process.platform === "win32")(
      "#when the helper is packed without u+x #then it fails on the execute bit",
      () => {
        const run = runVerifierOnPayload(
          [...complete, KEYCHAIN_HELPER],
          {},
          { args: ["--release"], modes: { [KEYCHAIN_HELPER]: 0o644 } },
        )
        expect(run.output).toContain(`not executable (u+x): ${KEYCHAIN_HELPER}`)
        expect(run.exitCode).toBe(1)
      },
    )

    test.skipIf(process.platform === "win32")("#when the helper is packed with mode 0755 #then it passes", () => {
      const run = runVerifierOnPayload(
        [...complete, KEYCHAIN_HELPER],
        {},
        { args: ["--release"], modes: { [KEYCHAIN_HELPER]: 0o755 } },
      )
      expect(run.output).not.toContain(KEYCHAIN_HELPER)
      expect(run.exitCode).toBe(0)
    })

    test.skipIf(process.platform === "win32")(
      "#when the helper is packed empty with mode 0755 #then it fails as empty",
      () => {
        const run = runVerifierOnPayload(
          [...complete, KEYCHAIN_HELPER],
          { [KEYCHAIN_HELPER]: "" },
          { args: ["--release"], modes: { [KEYCHAIN_HELPER]: 0o755 } },
        )
        expect(run.output).toContain(`empty artifact: ${KEYCHAIN_HELPER}`)
        expect(run.exitCode).toBe(1)
      },
    )

    test("#when the PR lane verifies without --release #then the helper is not required", () => {
      const run = runVerifierOnPayload(complete)
      expect(run.output).not.toContain(KEYCHAIN_HELPER)
      expect(run.exitCode).toBe(0)
    })
  })

  test("#given a payload missing only the omo daemon task-config runtime #when verified #then it fails naming that artifact", () => {
    const run = runVerifierOnPayload([
      ...PACKED_ARTIFACTS.filter((path) => path !== "plugin/runtime/task-config/index.js"),
      ...skillPaths(PACKED_SKILL_COUNT),
    ])
    expect(run.exitCode).toBe(1)
    expect(run.output).toContain("missing artifact: plugin/runtime/task-config/index.js")
  })

  describe("#given a packed payload whose only gap is the dag eval sdk", () => {
    describe("#when the verifier runs", () => {
      test("#then it fails naming plugin/runtime/dag/sdk.js as a missing artifact", () => {
        // given
        const payload = [
          ...PACKED_ARTIFACTS.filter((path) => path !== "plugin/runtime/dag/sdk.js"),
          ...skillPaths(PACKED_SKILL_COUNT),
        ]

        // when
        const run = runVerifierOnPayload(payload)

        // then
        expect(run.output).toContain("missing artifact: plugin/runtime/dag/sdk.js")
        expect(run.exitCode).toBe(1)
      })
    })
  })

  describe("#given the 5.1.1 layout: the category-coverage bundle reads a sibling asset only extensions/ ships", () => {
    test("#then it fails naming the unpacked sibling asset", () => {
      const payload = [
        ...PACKED_ARTIFACTS.filter((path) => path !== CATEGORY_COVERAGE_ASSET),
        "plugin/extensions/assets.generated.json",
        ...skillPaths(PACKED_SKILL_COUNT),
      ]

      const run = runVerifierOnPayload(payload, { [CATEGORY_COVERAGE_BUNDLE]: BUNDLED_SIBLING_READ })

      expect(run.output).toContain(
        `missing sibling asset: ${CATEGORY_COVERAGE_BUNDLE} reads ${CATEGORY_COVERAGE_ASSET}, which is not packed`,
      )
      expect(run.exitCode).toBe(1)
    })
  })

  describe("#given any packed bundle that reads a sibling file the payload does not ship", () => {
    test("#then the sibling-asset rule fails on its own, beyond the pinned artifact list", () => {
      const bundle = "plugin/runtime/dag/library.js"
      const payload = [...PACKED_ARTIFACTS, bundle, ...skillPaths(PACKED_SKILL_COUNT)]

      const run = runVerifierOnPayload(payload, {
        [bundle]: MINIFIED_SIBLING_READ.replace("assets.generated.json", "library-data.json"),
      })

      expect(run.output).not.toContain("missing artifact:")
      expect(run.output).toContain(
        `missing sibling asset: ${bundle} reads plugin/runtime/dag/library-data.json, which is not packed`,
      )
      expect(run.exitCode).toBe(1)
    })
  })

  describe("#given every sibling-asset reader ships its asset beside it", () => {
    test("#then both the bundled and the minified read shapes pass", () => {
      const payload = [
        ...PACKED_ARTIFACTS,
        "plugin/extensions/omo-computer-use.js",
        "plugin/extensions/assets.generated.json",
        ...skillPaths(PACKED_SKILL_COUNT),
      ]

      const run = runVerifierOnPayload(payload, {
        [CATEGORY_COVERAGE_BUNDLE]: BUNDLED_SIBLING_READ,
        "plugin/extensions/omo-computer-use.js": MINIFIED_SIBLING_READ,
      })

      expect(run.output).not.toContain("missing sibling asset:")
      expect(run.exitCode).toBe(0)
    })
  })

  describe("#given a packed payload carrying every pinned artifact", () => {
    describe("#when the verifier runs", () => {
      test("#then it passes with no missing-artifact error", () => {
        // given
        const payload = [...PACKED_ARTIFACTS, ...skillPaths(PACKED_SKILL_COUNT)]

        // when
        const run = runVerifierOnPayload(payload)

        // then
        expect(run.output).not.toContain("missing artifact:")
        expect(run.exitCode).toBe(0)
      })
    })
  })
})
