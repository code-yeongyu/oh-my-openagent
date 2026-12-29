/// <reference types="bun-types" />

import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import {
  findMissingPayloadPaths,
  requiredCodexInstallPaths,
  requiredFileDependencyPaths,
} from "./npm-payload-required-paths.mjs"

const canonicalCodexPromptPath = "packages/prompts-core/prompts/ultrawork/codex.md"
const repoRoot = join(import.meta.dir, "..")
const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function fixtureRepo(manifests: Record<string, unknown>): string {
  const root = mkdtempSync(join(tmpdir(), "npm-payload-required-paths-"))
  roots.push(root)
  for (const [path, manifest] of Object.entries(manifests)) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), JSON.stringify(manifest))
  }
  return root
}

// A payload `files` entry is a file or a directory; a required path is covered by an equal entry or one above it.
function uncovered(files: readonly string[], required: readonly string[]): string[] {
  return required.filter((path) => !files.some((entry) => path === entry || path.startsWith(`${entry}/`)))
}

function lazycodexPublishFiles(): string[] {
  const workflow = Bun.YAML.parse(readFileSync(join(repoRoot, ".github/workflows/publish.yml"), "utf8")) as {
    jobs: Record<string, { steps?: { name?: string; run?: string }[] }>
  }
  const step = Object.values(workflow.jobs)
    .flatMap((job) => job.steps ?? [])
    .find((candidate) => candidate.name === "Publish lazycodex-ai")
  const files = step?.run?.match(/\.files = (\[[^\n]+\])/)?.[1]
  if (files === undefined) throw new Error("the Publish lazycodex-ai step sets no .files list")
  return JSON.parse(files)
}

describe("npm payload required paths", () => {
  test("#given a Codex component that gains a production file: dependency #when the paths are derived #then its manifest and runtime targets are required, and dev-only links and pattern exports are not", () => {
    // given
    const root = fixtureRepo({
      "packages/omo-codex/plugin/package.json": { dependencies: { shared: "file:../../shared" } },
      "packages/omo-codex/plugin/components/new/package.json": {
        dependencies: { "new-core": "file:../../../../new-core", registry: "^1.0.0" },
        devDependencies: { "dev-core": "file:../../../../dev-core" },
      },
      "packages/shared/package.json": { exports: { ".": { types: "./index.d.ts", import: "./index.mjs" } } },
      "packages/new-core/package.json": {
        exports: {
          ".": { types: "./src/index.ts", import: "./src/index.ts" },
          "./lsp/*": { import: "./src/lsp/*.ts" },
        },
        bin: { "new-core": "./dist/cli.js" },
      },
      "packages/dev-core/package.json": { exports: { ".": "./src/index.ts" } },
    })

    // when
    const required = requiredFileDependencyPaths(root)

    // then
    expect(required).toEqual([
      "packages/new-core/dist/cli.js",
      "packages/new-core/package.json",
      "packages/new-core/src/index.ts",
      "packages/shared/index.mjs",
      "packages/shared/package.json",
    ])
  })

  test("#given this repository #when the Codex install requirements are resolved #then the canonical prompt and every production file: dependency are required", () => {
    // given / when
    const required = requiredCodexInstallPaths()

    // then
    expect(required).toContain(canonicalCodexPromptPath)
    for (const dependency of ["lsp-core", "lsp-daemon", "shared-skills"])
      expect(required).toContain(`packages/${dependency}/package.json`)
  })

  test("#given a payload without the required paths #when it is checked #then each missing path is reported", () => {
    // given
    const required = requiredCodexInstallPaths()

    // when
    const missing = findMissingPayloadPaths(["package.json", canonicalCodexPromptPath], required)

    // then
    expect(missing).toEqual(required.filter((path) => path !== canonicalCodexPromptPath))
    expect(findMissingPayloadPaths(required, required)).toEqual([])
  })

  test("#given a packed Codex installer entry without its generated bundle #when checked #then it reports the missing bundle", () => {
    // given
    const required = requiredCodexInstallPaths()
    const bundle = "packages/omo-codex/scripts/install-dist/install-local.mjs"
    const packed = required.filter((path) => path !== bundle)

    // when / then
    expect(findMissingPayloadPaths(packed, required)).toEqual([bundle])
  })

  test("#given both published payloads #when their files lists are read #then each covers every required Codex install path", () => {
    // given
    const required = requiredCodexInstallPaths()
    const rootFiles: string[] = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")).files

    // when / then
    expect(uncovered(lazycodexPublishFiles(), required)).toEqual([])
    expect(uncovered(rootFiles, required)).toEqual([])
  })
})
