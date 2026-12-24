import ts from "@typescript/typescript6"
import { describe, expect, it } from "bun:test"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

import { type buildExtension, SENPI_LOADER_ALIASES } from "../plugin/scripts/build-extension.mjs"
import { BUILD_HOOK_OUTER_BOUND_MS, createBuildFixture } from "../plugin/scripts/build-extension.test-support.mjs"

// The same build the build-extension tests read, made once per test process (#15460).
const fixture = createBuildFixture()
type SharedBuild = Awaited<ReturnType<typeof buildExtension>> & { readonly telemetryRecoveryOutputPath: string }

const packageRoot = fileURLToPath(new URL("..", import.meta.url))
const builtExtensionPath = join(packageRoot, "plugin", "extensions", "omo.js")
const builtTaskExtensionPath = join(packageRoot, "plugin", "extensions", "omo-task.js")
const builtMemoryDoctorExtensionPath = join(packageRoot, "plugin", "extensions", "omo-memory-doctor.js")
const builtThreadClientExtensionPath = join(packageRoot, "plugin", "extensions", "omo-thread-client.js")
const builtWakeExtensionPath = join(packageRoot, "plugin", "extensions", "omo-wake.js")
const builtFeedbackExtensionPath = join(packageRoot, "plugin", "extensions", "omo-feedback.js")
const builtDesktopToolkitExtensionPath = join(packageRoot, "plugin", "extensions", "omo-desktop-toolkit.js")
const builtClaimReceiptExtensionPath = join(packageRoot, "plugin", "extensions", "omo-claim-receipt.js")
const builtMemoryMemfsExtensionPath = join(packageRoot, "plugin", "extensions", "omo-memory-memfs.js")
const builtMemoryPalaceExtensionPath = join(packageRoot, "plugin", "extensions", "omo-memory-palace.js")
const builtMemoryCommandsExtensionPath = join(packageRoot, "plugin", "extensions", "omo-memory-commands.js")
const builtDeviceAccountExtensionPath = join(packageRoot, "plugin", "extensions", "omo-device-account.js")
const builtMemorySyncRpcExtensionPath = join(packageRoot, "plugin", "extensions", "omo-memory-sync-rpc.js")
const builtSessionHistoryExtensionPath = join(packageRoot, "plugin", "extensions", "omo-session-history.js")
const builtRecallStoreExtensionPath = join(packageRoot, "plugin", "extensions", "omo-recall-store.js")
const builtDeviceServiceExtensionPath = join(packageRoot, "plugin", "extensions", "omo-device-service.js")
const builtClaudeCodeExtensionPath = join(packageRoot, "plugin", "extensions", "omo-claude-code.js")
const builtPostEditExtensionPath = join(packageRoot, "plugin", "extensions", "omo-post-edit.js")
const builtTelemetryPosthogExtensionPath = join(packageRoot, "plugin", "extensions", "omo-telemetry-posthog.js")
const builtTelemetryOtlpExtensionPath = join(packageRoot, "plugin", "extensions", "omo-telemetry-otlp.js")
const builtComputerUseExtensionPath = join(packageRoot, "plugin", "extensions", "omo-computer-use.js")
const builtTelemetryRecoveryExtensionPath = join(packageRoot, "plugin", "extensions", "omo-telemetry-recovery.js")

const EXPECTED_SENPI_LOADER_ALIASES = [
  "@earendil-works/pi-coding-agent",
  "@earendil-works/pi-agent-core",
  "@earendil-works/pi-tui",
  "@earendil-works/pi-ai",
  "@earendil-works/pi-ai/compat",
  "@earendil-works/pi-ai/oauth",
  "@code-yeongyu/senpi",
  "@code-yeongyu/senpi/engine-trust",
  "@code-yeongyu/senpi/session-worker-data",
  "@mariozechner/pi-coding-agent",
  "@mariozechner/pi-agent-core",
  "@mariozechner/pi-tui",
  "@mariozechner/pi-ai",
  "@mariozechner/pi-ai/compat",
  "@mariozechner/pi-ai/oauth",
  "typebox",
  "typebox/compile",
  "typebox/value",
  "@sinclair/typebox",
  "@sinclair/typebox/compile",
  "@sinclair/typebox/value",
] as const

describe("omo-senpi bundle purity", () => {
  it(
    "#given the eval SDKs and the telemetry sidecar #when imports and build inputs are inspected #then the toolkit SDK bundles no node_modules, the bunshin-ts SDK bundles only its own packages, the sidecar carries no posthog-node code, and no bundle inlines a UMD build",
    async () => {
      for (const sdk of ["agent-toolkit-sdk", "bunshin-ts"]) {
        const path = join(packageRoot, "plugin", "runtime", sdk, "sdk.js")
        expect(existsSync(path), `missing built SDK at ${path}`).toBe(true)
        const imports = collectStaticImportSpecifiers(readFileSync(path, "utf8"))
        expect(imports.length).toBeGreaterThan(0)
        expect(imports.filter((specifier) => !specifier.startsWith("node:"))).toEqual([])
      }
      const built: SharedBuild = await fixture.sharedOutputs()
      const { toolkitSdkInputs } = built
      expect(toolkitSdkInputs.length).toBeGreaterThan(0)
      expect(toolkitSdkInputs.filter((input) => input.replaceAll("\\\\", "/").includes("node_modules/"))).toEqual([])
      // The bunshin-ts SDK is its entry files, the two vendored packages and their one npm dependency; no senpi runtime.
      // Plus device-service-core's state-dir rule (#13597), a node-builtins-only file, so the transport pick never guesses,
      // and the call-time home resolver it reads the home through (#15526), node:os only.
      const bunshinTsInputs = built.bunshinTsInputs.map((input) => input.replaceAll("\\", "/"))
      expect(
        bunshinTsInputs.filter(
          (input) =>
            !/(src\/components\/remote\/bunshin-ts\/bunshin-ts-[a-z-]+\.ts|\/vendor\/bunshin-ts(-relay)?\/index\.js|\/node_modules\/@sinclair\/typebox\/.+|(^|\/)packages\/device-service-core\/src\/state-dir\.ts|(^|\/)packages\/utils\/src\/home-directory\.ts)$/.test(
              input,
            ),
        ),
      ).toEqual([])
      expect(bunshinTsInputs.some((input) => input.endsWith("/vendor/bunshin-ts/index.js"))).toBe(true)
      expect(bunshinTsInputs.some((input) => input.endsWith("/vendor/bunshin-ts-relay/index.js"))).toBe(true)
      // The sidecar gets the PostHog class from the main bundle; its gzip/Sentry top-level code must not come along.
      const { telemetryRecoveryInputs } = built
      expect(telemetryRecoveryInputs.length).toBeGreaterThan(0)
      expect(
        telemetryRecoveryInputs.filter((input) =>
          /posthog-node|telemetry-core\/src\/(index|posthog-client)\.ts$/.test(input.replaceAll("\\", "/")),
        ),
      ).toEqual([])
      expect(collectStaticImportSpecifiers(readFileSync(built.telemetryRecoveryOutputPath, "utf8"))).not.toContain(
        "node:zlib",
      )
      // #15475: a UMD build resolves its sibling modules at run time (`require("./impl/format")`), which a
      // single-file bundle does not ship, so the packaged binary died loading omo.js. Packages are taken from
      // their ESM entry (jsonc-parser: `jsonc-parser/lib/esm/main.js`).
      const umdInputs = Object.entries(built).flatMap(([name, inputs]) =>
        name.endsWith("Inputs") && Array.isArray(inputs)
          ? inputs
              .map((input: string) => input.replaceAll("\\", "/"))
              .filter((input: string) => /\/node_modules\/.+\/umd\//.test(input))
              .map((input: string) => `${name}: ${input}`)
          : [],
      )
      expect(umdInputs).toEqual([])
    },
    BUILD_HOOK_OUTER_BOUND_MS,
  )

  it("#given the senpi loader aliases #when tested #then the shared build constant pins every peer", () => {
    expect(SENPI_LOADER_ALIASES).toEqual([...EXPECTED_SENPI_LOADER_ALIASES])
  })

  it("#given built extension artifacts #when static imports are inspected #then only senpi peers and node builtins remain external", () => {
    const allowed = new Set<string>(SENPI_LOADER_ALIASES)
    for (const path of [
      builtExtensionPath,
      builtTaskExtensionPath,
      builtComputerUseExtensionPath,
      builtMemoryDoctorExtensionPath,
      builtMemoryMemfsExtensionPath,
      builtMemoryPalaceExtensionPath,
      builtMemoryCommandsExtensionPath,
      builtDeviceAccountExtensionPath,
      builtMemorySyncRpcExtensionPath,
      builtSessionHistoryExtensionPath,
      builtRecallStoreExtensionPath,
      builtDeviceServiceExtensionPath,
      builtClaudeCodeExtensionPath,
      builtPostEditExtensionPath,
      builtTelemetryPosthogExtensionPath,
      builtTelemetryOtlpExtensionPath,
      builtThreadClientExtensionPath,
      builtWakeExtensionPath,
      builtTelemetryRecoveryExtensionPath,
      builtFeedbackExtensionPath,
      builtDesktopToolkitExtensionPath,
      builtClaimReceiptExtensionPath,
    ]) {
      expect(existsSync(path), `missing built extension at ${path}`).toBe(true)
      const imports = collectStaticImportSpecifiers(readFileSync(path, "utf8"))
      const forbidden = imports.filter((specifier) => !specifier.startsWith("node:") && !allowed.has(specifier))
      expect(forbidden).toEqual([])
    }
  })
})

function collectStaticImportSpecifiers(source: string): string[] {
  const ast = ts.createSourceFile("bundle.mjs", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
  return [
    ...new Set(
      ast.statements.flatMap((s) =>
        (ts.isImportDeclaration(s) || ts.isExportDeclaration(s)) &&
        s.moduleSpecifier &&
        ts.isStringLiteral(s.moduleSpecifier)
          ? [s.moduleSpecifier.text]
          : [],
      ),
    ),
  ].sort()
}

it("static import parsing ignores import-like string content, not real minified import/export edges", () => {
  expect(
    collectStaticImportSpecifiers('import{x}from"peer";export*from"pkg";const a=["import ","from"];import("lazy");'),
  ).toEqual(["peer", "pkg"])
})
