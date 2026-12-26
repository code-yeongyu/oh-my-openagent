import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { pathToFileURL } from "node:url"

import { prepareDevinRetryEngine } from "../bin/lib/devin-retry-engine.js"
import { prepareInstalledEngine } from "../bin/lib/engine-prepare.js"

const EXPECTED_DEVIN_CATCHALL_RETRY_PATTERN = "there is an issue with this request, please try a different model"

const roots: string[] = []

function write(path: string, contents: string): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, contents)
}

function retrySource(): string {
  return `function buildProviderErrorPattern(patterns) {
    return new RegExp(patterns.join("|"), "i");
}
const RETRYABLE_PROVIDER_ERROR_PATTERN = buildProviderErrorPattern([
    "subscription_sharing_usage_unavailable",
    "subscription_sharing_user_unavailable",
]);
export function isRetryableAssistantError(message) {
    return message.stopReason === "error" && RETRYABLE_PROVIDER_ERROR_PATTERN.test(message.errorMessage ?? "");
}
`
}

function createEngine(): string {
  const container = mkdtempSync(join(tmpdir(), "omo-devin-retry-"))
  roots.push(container)
  const root = join(container, "node_modules", "@code-yeongyu", "senpi")
  write(
    join(root, "package.json"),
    JSON.stringify({ name: "@code-yeongyu/senpi", version: "2026.12.20-7", type: "module" }),
  )
  write(
    join(container, "node_modules", "@earendil-works", "pi-ai", "package.json"),
    JSON.stringify({ name: "@earendil-works/pi-ai", version: "2026.12.20-7", type: "module" }),
  )
  write(join(container, "node_modules", "@earendil-works", "pi-ai", "dist", "utils", "retry.js"), retrySource())
  write(
    join(root, "dist", "bundle", "chunks", "chunk-retry.js"),
    `const patterns=buildProviderErrorPattern(["overloaded","subscription_sharing_user_unavailable"]),DEFAULT_MAX_AGENT_RETRY_DELAY_MS=6e4;\n`,
  )
  write(
    join(root, "dist", "bundle", "chunks", "session-worker.js"),
    `const workerPatterns=buildProviderErrorPattern(["overloaded","subscription_sharing_user_unavailable"]),DEFAULT_MAX_AGENT_RETRY_DELAY_MS=6e4;\n`,
  )
  return root
}

function retryFile(root: string): string {
  return join(root, "..", "..", "@earendil-works", "pi-ai", "dist", "utils", "retry.js")
}

function bundleFile(root: string, name: string): string {
  return join(root, "dist", "bundle", "chunks", name)
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe("Devin catch-all retry engine preparation", () => {
  describe("#given a pinned engine whose bundled and unbundled classifiers predate the upstream fix", () => {
    describe("#when the engine is prepared", () => {
      test("#then both distribution forms carry only the exact catch-all sentence", () => {
        const root = createEngine()
        prepareInstalledEngine(root)
        for (const path of [
          retryFile(root),
          bundleFile(root, "chunk-retry.js"),
          bundleFile(root, "session-worker.js"),
        ]) {
          const source = readFileSync(path, "utf8")
          expect(source).toContain(EXPECTED_DEVIN_CATCHALL_RETRY_PATTERN)
          expect(source.indexOf(EXPECTED_DEVIN_CATCHALL_RETRY_PATTERN)).toBe(
            source.lastIndexOf(EXPECTED_DEVIN_CATCHALL_RETRY_PATTERN),
          )
        }
      })

      test("#then the patched unbundled classifier retries the catch-all and not a concrete validation error", async () => {
        const root = createEngine()
        prepareDevinRetryEngine(root)
        const retry = await import(`${pathToFileURL(retryFile(root)).href}?prepared`)
        const transient = {
          stopReason: "error",
          errorMessage:
            "Devin stream error invalid_argument: There is an issue with this request, please try a different model.",
        }
        const validation = {
          stopReason: "error",
          errorMessage: "Devin stream error invalid_argument: max_tokens must be greater than or equal to 1",
        }
        expect(retry.isRetryableAssistantError(transient)).toBe(true)
        expect(retry.isRetryableAssistantError(validation)).toBe(false)
      })
    })

    describe("#when the engine root is a package-manager symlink", () => {
      test("#then the sibling pi-ai dependency is still patched through the real install location", () => {
        const root = createEngine()
        const linkContainer = mkdtempSync(join(tmpdir(), "omo-devin-retry-link-"))
        roots.push(linkContainer)
        const linkedRoot = join(linkContainer, "node_modules", "@code-yeongyu", "senpi")
        mkdirSync(dirname(linkedRoot), { recursive: true })
        symlinkSync(root, linkedRoot, process.platform === "win32" ? "junction" : "dir")
        prepareDevinRetryEngine(linkedRoot)
        expect(readFileSync(retryFile(root), "utf8")).toContain(EXPECTED_DEVIN_CATCHALL_RETRY_PATTERN)
      })
    })

    describe("#when preparation runs a second time", () => {
      test("#then every patched file stays byte-identical", () => {
        const root = createEngine()
        prepareDevinRetryEngine(root)
        const before = [retryFile(root), bundleFile(root, "chunk-retry.js"), bundleFile(root, "session-worker.js")].map(
          (path) => readFileSync(path, "utf8"),
        )
        prepareDevinRetryEngine(root)
        const after = [retryFile(root), bundleFile(root, "chunk-retry.js"), bundleFile(root, "session-worker.js")].map(
          (path) => readFileSync(path, "utf8"),
        )
        expect(after).toEqual(before)
      })
    })
  })

  describe("#given an engine that already carries the upstream sentence", () => {
    describe("#when the engine is prepared", () => {
      test("#then the files remain byte-identical", () => {
        const root = createEngine()
        write(
          retryFile(root),
          retrySource().replace(
            '    "subscription_sharing_user_unavailable",\n',
            `    "subscription_sharing_user_unavailable",\n    "${EXPECTED_DEVIN_CATCHALL_RETRY_PATTERN}",\n`,
          ),
        )
        for (const name of ["chunk-retry.js", "session-worker.js"]) {
          write(
            bundleFile(root, name),
            readFileSync(bundleFile(root, name), "utf8").replace(
              '"subscription_sharing_user_unavailable"]),',
              `"subscription_sharing_user_unavailable","${EXPECTED_DEVIN_CATCHALL_RETRY_PATTERN}"]),`,
            ),
          )
        }
        const before = [retryFile(root), bundleFile(root, "chunk-retry.js"), bundleFile(root, "session-worker.js")].map(
          (path) => readFileSync(path, "utf8"),
        )
        prepareDevinRetryEngine(root)
        const after = [retryFile(root), bundleFile(root, "chunk-retry.js"), bundleFile(root, "session-worker.js")].map(
          (path) => readFileSync(path, "utf8"),
        )
        expect(after).toEqual(before)
      })
    })
  })

  describe("#given an existing unbundled classifier with an unknown shape", () => {
    describe("#when the engine is prepared", () => {
      test("#then preparation fails loud instead of leaving a half-patched engine", () => {
        const root = createEngine()
        write(retryFile(root), "export function isRetryableAssistantError() { return false }\n")
        expect(() => prepareDevinRetryEngine(root)).toThrow("omo-ai: unsupported Senpi")
      })
    })
  })

  describe("#given an existing bundled classifier with an unknown shape", () => {
    describe("#when the engine is prepared", () => {
      test("#then preparation fails loud instead of leaving the CLI unpatched", () => {
        const root = createEngine()
        write(bundleFile(root, "chunk-retry.js"), 'const marker="subscription_sharing_user_unavailable";\n')
        write(bundleFile(root, "session-worker.js"), "export {};\n")
        expect(() => prepareDevinRetryEngine(root)).toThrow("omo-ai: unsupported Senpi bundled retry classifier")
      })
    })
  })

  describe("#given an engine without a retry classifier surface", () => {
    describe("#when the engine is prepared", () => {
      test("#then preparation is a no-op", () => {
        const root = createEngine()
        rmSync(join(root, "..", "..", "@earendil-works"), { recursive: true, force: true })
        rmSync(join(root, "dist"), { recursive: true, force: true })
        expect(prepareDevinRetryEngine(root)).toBe(false)
      })
    })
  })
})
