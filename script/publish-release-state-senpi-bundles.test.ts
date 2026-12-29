/// <reference types="bun-types" />

import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, relative, sep } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { POSIX_WORKFLOW_ONLY } from "./fixtures/workflow-shell"
import { RELEASE_SCHEMA_FILES } from "./release-state-paths.mjs"

const repoRoot = join(import.meta.dir, "..")
const procedure = fileURLToPath(new URL("../.github/scripts/release-state-stamp.sh", import.meta.url))
const buildCore: unknown = await import(
  pathToFileURL(join(repoRoot, "packages/omo-senpi/plugin/scripts/build-extension-outputs.mjs")).href
)

function bundleOutputs(): string[] {
  if (
    typeof buildCore !== "object" ||
    buildCore === null ||
    !("resolveOutputs" in buildCore) ||
    typeof buildCore.resolveOutputs !== "function"
  ) throw new Error("Senpi build no longer exports resolveOutputs")
  const outputs: unknown = buildCore.resolveOutputs({})
  if (typeof outputs !== "object" || outputs === null) throw new Error("resolveOutputs returned no output map")
  return Object.values(outputs)
    .filter((path): path is string => typeof path === "string")
    .map((path) => relative(repoRoot, path).split(sep).join("/"))
}

const git = (cwd: string, ...args: string[]) => {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" })
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`)
  return result.stdout.trim()
}

const nativeOutputs = [
  "packages/omo-native/bin/lib/service-auth.generated.js",
  "packages/omo-native/bin/lib/remote-sdk.generated.js",
  "packages/omo-native/bin/lib/omo-sdk.generated.js",
]
const codex = "packages/omo-codex/scripts/install-dist/install-local.mjs"
const trace = "packages/omo-senpi/bundle-inputs.json"
const sdk = "packages/omo-senpi/plugin/runtime/omo-sdk"
const oldChunk = `${sdk}/chunk-062nfk8x-QkFqwr-b5FxdPU-9.js`
const newChunk = `${sdk}/chunk-062nfk8x-PO2Ft8t7bcaMXp5P.js`
const ignoredRuntime = "packages/omo-senpi/plugin/runtime/lsp-daemon/dist/cli.js"

describe.skipIf(POSIX_WORKFLOW_ONLY)("release-state stamping of generated artifacts", () => {
  // #16465 and #9568: the historical trace compares the real index, not just files in the checkout.
  test.each(["legacy", "migrated", "dist-only"] as const)(
    "stages only the outputs required by the %s policy basis",
    (mode) => {
      const root = mkdtempSync(join(tmpdir(), "omo-release-state-"))
      try {
        const write = (path: string, text: string) => {
          mkdirSync(join(root, dirname(path)), { recursive: true })
          writeFileSync(join(root, path), text)
        }
        git(root, "init", "-q")
        write(".gitignore", "packages/omo-senpi/plugin/runtime/lsp-daemon/\n")
        const senpiOutputs = [...new Set([...bundleOutputs(), `${sdk}/stamp.json`])]
        for (const path of [...nativeOutputs, ...senpiOutputs, codex, trace, oldChunk, ...RELEASE_SCHEMA_FILES])
          write(path, "before\n")
        if (mode !== "dist-only") write("script/release-written-schemas.ts", "export {}\n")
        if (mode === "migrated") write("script/regenerable-dev-artifacts.mjs", "export {}\n")
        git(root, "add", "-A")
        git(root, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "base")
        const basis = git(root, "rev-parse", "HEAD")
        // Emergency preparation may overlay current tooling without changing the selected base's artifact mode.
        write("script/regenerable-dev-artifacts.mjs", "export {}\n")
        if (mode === "migrated") {
          for (const path of [...senpiOutputs, codex, trace]) write(path, "unrelated built bytes\n")
        }
        const result = spawnSync("bash", ["-euo", "pipefail", "-c", `
          source "$1"
          bun() {
            case "$*" in
              "script/build-service-auth.ts") printf 'version 2\\n' > "${nativeOutputs[0]}" ;;
              "script/build-remote-sdk.ts")
                for path in ${nativeOutputs.slice(1).join(" ")}; do printf 'version 2\\n' > "$path"; done ;;
              "script/build-schema.ts assets")
                [ "$MODE" != dist-only ]
                for path in ${RELEASE_SCHEMA_FILES.join(" ")}; do printf 'release schema\\n' > "$path"; done ;;
              "run build:codex-install")
                [ "$MODE" != migrated ]
                printf 'codex version 2\\n' > "${codex}" ;;
              *) return 2 ;;
            esac
          }
          node() {
            [ "$MODE" != migrated ]
            case "$*" in
              "packages/omo-senpi/plugin/scripts/build-extension.mjs")
                for path in ${senpiOutputs.join(" ")}; do printf 'senpi version 2\\n' > "$path"; done
                rm "${oldChunk}"
                printf 'new chunk\\n' > "${newChunk}"
                mkdir -p "${dirname(ignoredRuntime)}"
                printf 'ignored staging output\\n' > "${ignoredRuntime}" ;;
              "packages/omo-senpi/plugin/scripts/bundle-inputs.mjs")
                git diff --cached --quiet -- "${newChunk}" && return 2
                [ "$(git show ":${newChunk}")" = 'new chunk' ]
                ! git cat-file -e ":${oldChunk}" 2>/dev/null
                [ "$(git show ":${codex}")" = 'codex version 2' ]
                [ "$(git show ":${nativeOutputs[1]}")" = 'version 2' ]
                printf '%s\\n' "${newChunk}" > "${trace}" ;;
              *) return 2 ;;
            esac
          }
          stage_release_outputs
        `, "bash", procedure], {
          cwd: root,
          encoding: "utf8",
          env: { ...process.env, MODE: mode, RELEASE_STATE_BASE_SHA: basis },
        })
        expect(result.status, result.stderr).toBe(0)
        const expected = [
          ...nativeOutputs,
          ...(mode === "dist-only" ? [] : RELEASE_SCHEMA_FILES),
          ...(mode === "migrated" ? [] : [...senpiOutputs, codex, trace, oldChunk, newChunk]),
        ]
        expect(git(root, "diff", "--cached", "--no-renames", "--name-only").split("\n").sort()).toEqual(expected.sort())
        if (mode !== "migrated") expect(git(root, "show", `:${trace}`)).toBe(newChunk)
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    },
  )
})

// #12046: the staged service-auth bundle uses the version written by the stamp, not the previous checkout version.
test("stages generated outputs after the native manifest version bump", () => {
  const apply = readFileSync(procedure, "utf8").split("apply_release_stamp() {")[1] ?? ""
  const bump = apply.indexOf("packages/omo-native/package.json > tmp.json")
  expect(bump).toBeGreaterThanOrEqual(0)
  expect(apply.indexOf("\n  stage_release_outputs\n")).toBeGreaterThan(bump)
})
