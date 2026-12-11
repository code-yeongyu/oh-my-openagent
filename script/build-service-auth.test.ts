import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join, relative, sep } from "node:path"
import { fileURLToPath } from "node:url"

import { resolveOutputs } from "../packages/omo-senpi/plugin/scripts/build-extension-outputs.mjs"
import { buildServiceAuth } from "./build-service-auth"

const root = fileURLToPath(new URL("..", import.meta.url))
const BUNDLE = "packages/omo-native/bin/lib/service-auth.generated.js"
const GENERATOR = "script/build-service-auth.ts"

/**
 * Build code that names the bundle without writing it (#12603). Each entry says why it is not a generator; a file that
 * starts naming the bundle fails the guard below until it is either listed here for a reason or removed, so a second
 * writer of the bundle cannot appear unnoticed.
 */
const NAMES_WITHOUT_WRITING: Readonly<Record<string, string>> = {
  ".github/workflows/refresh-model-capabilities.yml": "comment on why bun install must not rebuild generated bundles",
  "script/release-state-paths.mjs": "registry of generated paths the release-state check compares",
  "script/no-raw-tls-client-allowlist.ts": "allowlist entry for the bundled TLS client",
  "script/sdk-parity/reachable.ts": "maps the bundle back to its source entry for SDK parity",
  ".github/workflows/ci.yml": "comment on why the omo-ai payload job builds generated outputs before packing (#9903)",
  "script/generated-bundles.ts":
    "declares the bundle as build-service-auth.ts's fixed output in the release generator table (#9903)",
  "script/verify-omo-ai-payload.mjs": "requires the bundle in the packed omo-ai payload",
}

// Where build and release code lives: every script that writes a committed artifact sits under one of these.
const BUILD_CODE = /^(?:script\/|\.github\/(?:scripts|workflows)\/|packages\/[^/]+\/(?:plugin\/)?scripts\/)/
const CODE_FILE = /\.(?:[cm]?[jt]s|sh|ya?ml)$/
const TEST_FILE = /\.test(?:-support)?\.[cm]?[jt]s$/
const NAMES_BUNDLE = /service-auth(?:\\\\)?\.generated/

function trackedFiles(): string[] {
  const listed = Bun.spawnSync(["git", "ls-files", "-z"], { cwd: root })
  if (listed.exitCode !== 0) throw new Error(`git ls-files failed: ${listed.stderr.toString()}`)
  return listed.stdout.toString().split("\0").filter(Boolean)
}

function manifestScripts(path: string): string {
  const manifest = JSON.parse(readFileSync(join(root, path), "utf8")) as { scripts?: Record<string, string> }
  return Object.values(manifest.scripts ?? {}).join("\n")
}

function pathsIn(value: unknown): string[] {
  if (typeof value === "string") return [value]
  if (Array.isArray(value)) return value.flatMap(pathsIn)
  if (typeof value === "object" && value !== null) return Object.values(value).flatMap(pathsIn)
  return []
}

describe("the native auth bundle has exactly one generator (#12603)", () => {
  test("the native auth bundle matches its source", async () => {
    await buildServiceAuth(true)
  })

  test("only script/build-service-auth.ts among the build code names the bundle as an output", () => {
    const files = trackedFiles()
    const buildCode = files.filter(
      (path) => BUILD_CODE.test(path) && CODE_FILE.test(path) && !TEST_FILE.test(path) && path !== BUNDLE,
    )
    const naming = buildCode.filter((path) => NAMES_BUNDLE.test(readFileSync(join(root, path), "utf8")))
    expect(naming.sort()).toEqual([GENERATOR, ...Object.keys(NAMES_WITHOUT_WRITING)].sort())

    const manifests = files.filter((path) => path === "package.json" || /^packages\/[^/]+\/package\.json$/.test(path))
    expect(manifests.filter((path) => NAMES_BUNDLE.test(manifestScripts(path)))).toEqual([])
  })

  test("the extension build writes only inside the plugin, so building it before service-auth leaves the bundle current", () => {
    const plugin = join(root, "packages", "omo-senpi", "plugin") + sep
    const outputs = pathsIn(resolveOutputs({}))
    expect(outputs.length).toBeGreaterThan(0)
    expect(outputs.filter((path) => !path.startsWith(plugin)).map((path) => relative(root, path))).toEqual([])
    expect(outputs.map((path) => relative(root, path))).not.toContain(BUNDLE)
  })
})
