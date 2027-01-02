/// <reference types="bun-types" />

// An npm install trusts one archive per Mac host, by the sha256 its package was published with. A rerun of the release
// signs again and gets other bytes; the step below keeps the archive the published package names. It runs as publish.yml
// has it, with npm and gh as stubs.

import { afterEach, beforeEach, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { POSIX_WORKFLOW_ONLY } from "./fixtures/workflow-shell"
import { runBlock } from "./release-workflow-test-steps"
import { removeTempRoot } from "./remove-temp-root"

const workflow = readFileSync(new URL("../.github/workflows/publish.yml", import.meta.url), "utf8").replace(
  /\r\n/g,
  "\n",
)
const keep = runBlock(
  workflow,
  "      - name: Keep the computer engine archives the published omo-ai names\n",
  "      - name: Upload release assets\n",
)
const HOSTS = ["darwin-arm64", "darwin-x64"] as const
const archive = (host: string) => `omo-computer-engine-${host}.tar.gz`
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex")

let root = ""
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "omo-computer-npm-release-"))
  for (const dir of ["bin", "tmp", "released", "published/package/bin", ".omo/release-binaries"]) {
    mkdirSync(join(root, dir), { recursive: true })
  }
  for (const host of HOSTS) writeFileSync(join(root, ".omo/release-binaries", archive(host)), `rebuilt ${host}`)
  stub("curl", 'printf "%s" "${NPM_STATUS}"')
  stub("npm", `tar -czf omo-ai-5.0.0.tgz -C "${root}/published" package`)
  stub("gh", `[ -f "${root}/released/$5" ] && cp "${root}/released/$5" "$7/"`)
  stub("shasum", '[ "$1" = -a ] && [ "$2" = 256 ] || exit 2; shift 2; exec sha256sum "$@"')
})
afterEach(() => removeTempRoot(root))

function stub(name: string, body: string): void {
  writeFileSync(join(root, "bin", name), `#!/bin/bash\n${body}\n`)
  chmodSync(join(root, "bin", name), 0o755)
}

/** The published package names the archives with this content. */
function published(content: (host: string) => string): void {
  const hosts = Object.fromEntries(HOSTS.map((host) => [host, { sha256: sha256(content(host)) }]))
  writeFileSync(join(root, "published/package/bin/computer-engine.json"), JSON.stringify({ release: "5.0.0", hosts }))
}

function rerun(npmStatus = "200") {
  const { status, stdout } = spawnSync("bash", ["-e", "-c", keep], {
    cwd: root,
    env: {
      ...process.env,
      PATH: `${join(root, "bin")}:${process.env.PATH ?? ""}`,
      TMPDIR: join(root, "tmp"),
      VERSION: "5.0.0",
      OMO_AI_VERSION: "5.0.0",
      NPM_STATUS: npmStatus,
    },
    encoding: "utf8",
  })
  const uploads = HOSTS.map((host) => readFileSync(join(root, ".omo/release-binaries", archive(host)), "utf8"))
  return { status, stdout, uploads }
}

test.skipIf(POSIX_WORKFLOW_ONLY)(
  "a rerun uploads the archives the published package names, not the rebuilt ones",
  () => {
    published((host) => `first ${host}`)
    for (const host of HOSTS) writeFileSync(join(root, "released", archive(host)), `first ${host}`)

    expect(rerun()).toMatchObject({ status: 0, uploads: ["first darwin-arm64", "first darwin-x64"] })
  },
)

test.skipIf(POSIX_WORKFLOW_ONLY)("the release stops when nothing has the archive the published package names", () => {
  published((host) => `first ${host}`)
  expect(rerun()).toMatchObject({ status: 1, stdout: expect.stringContaining(archive("darwin-arm64")) })

  // An archive of the release that is not the named one either does not count.
  for (const host of HOSTS) writeFileSync(join(root, "released", archive(host)), `second ${host}`)
  expect(rerun()).toMatchObject({ status: 1, uploads: ["rebuilt darwin-arm64", "rebuilt darwin-x64"] })
})

test.skipIf(POSIX_WORKFLOW_ONLY)("matching archives and a package that names none leave the build as it is", () => {
  expect(rerun()).toMatchObject({ status: 0, uploads: ["rebuilt darwin-arm64", "rebuilt darwin-x64"] })

  published((host) => `rebuilt ${host}`)
  expect(rerun()).toMatchObject({ status: 0, uploads: ["rebuilt darwin-arm64", "rebuilt darwin-x64"] })
})

test.skipIf(POSIX_WORKFLOW_ONLY)("a version npm does not have keeps the build, and no answer stops the release", () => {
  published((host) => `first ${host}`)
  expect(rerun("404")).toMatchObject({ status: 0, uploads: ["rebuilt darwin-arm64", "rebuilt darwin-x64"] })
  expect(rerun("503")).toMatchObject({ status: 1, stdout: expect.stringContaining("HTTP 503") })
  expect(rerun("000").status).toBe(1)
})

test("the archives are compared in every run that uploads them, whatever the probe at its start said", () => {
  const step = workflow.slice(workflow.indexOf("      - name: Keep the computer engine archives"))
  const upload = workflow.slice(workflow.indexOf("      - name: Upload release assets\n"))
  const condition = (text: string) => /^ {8}if: (.*)$/m.exec(text)?.[1]
  expect(condition(step)).toBe(condition(upload))
})

test("both ways to build the signed engines keep them as long for a rerun of the release", () => {
  const platform = readFileSync(new URL("../.github/workflows/publish-platform.yml", import.meta.url), "utf8")
  const kept = [
    ...platform.matchAll(
      /^ {10}name: desktop-engine-darwin-(?:arm64|x64)\r?\n(?: {10}.*\r?\n)*? {10}retention-days: (\d+)/gm,
    ),
  ]
  expect(kept.map(([, days]) => days)).toEqual(["14", "14", "14", "14"])
})
