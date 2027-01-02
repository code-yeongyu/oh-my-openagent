/// <reference types="bun-types" />

import { afterEach, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { fileURLToPath } from "node:url"
import { basename, join } from "node:path"
import {
  DESKTOP_ENGINE_RELEASE_HOSTS,
  desktopEngineReleaseAssetName,
} from "../packages/senpi-desktop-engine/src/release-assets"
import { writeDesktopEngineChecksums } from "./desktop-engine-release"
import { writeFixture } from "./fixtures/operator-darwin-artifacts"
import { hermeticBashEnv, POSIX_WORKFLOW_ONLY } from "./fixtures/workflow-shell"

/**
 * Release asset contract (#13921): with operator_darwin_artifacts set, release v<ver> still carries
 * senpi-desktop-engine-checksums.txt with all six engines (the desktop fetch refuses a file missing any host),
 * and its darwin lines are the verified operator engines. Replays the operator-darwin staging step and its
 * upload-artifact steps from the parsed publish-platform.yml, the release job's `desktop-engine-*` download
 * from publish.yml, and the release's own checksum writer.
 */

type Step = {
  id?: string
  env?: Record<string, string>
  name?: string
  run?: string
  uses?: string
  with?: Record<string, string>
}
type Workflow = { jobs: Record<string, { steps?: Step[] }> }
const load = (file: string): Workflow =>
  Bun.YAML.parse(
    readFileSync(new URL(`../.github/workflows/${file}`, import.meta.url), "utf8").replace(/\r\n/g, "\n"),
  ) as Workflow
const steps = (workflow: Workflow, job: string): Step[] => workflow.jobs[job]?.steps ?? []

const scratch: string[] = []
afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true })
})

test.skipIf(POSIX_WORKFLOW_ONLY)(
  "operator mode publishes senpi-desktop-engine-checksums.txt with the verified darwin engines and the hosted ones",
  () => {
    const fixture = writeFixture()
    const root = mkdtempSync(join(tmpdir(), "operator-darwin-release-"))
    scratch.push(fixture.dir, root)

    // operator-darwin: stage the verified files under the hosted artifact layout, then "upload" each artifact.
    const operator = steps(load("publish-platform.yml"), "operator-darwin")
    const stage =
      operator.find((step) => step.name === "Stage verified artifacts under the hosted artifact layout")?.run ?? ""
    const staged = spawnSync("bash", ["-c", stage], {
      cwd: root,
      env: hermeticBashEnv(join(root, "tmp"), { OPERATOR_DARWIN_DIR: fixture.dir }),
      encoding: "utf8",
    })
    expect(staged.status).toBe(0)
    const artifacts = join(root, "artifacts")
    for (const upload of operator.filter((step) => step.uses?.startsWith("actions/upload-artifact"))) {
      const name = upload.with?.name ?? ""
      const path = join(root, upload.with?.path ?? "")
      mkdirSync(join(artifacts, name), { recursive: true })
      if ((upload.with?.path ?? "").endsWith("/")) cpSync(path, join(artifacts, name), { recursive: true })
      else cpSync(path, join(artifacts, name, basename(path)))
    }
    // Record the actual operator outputs and the non-Darwin engine matrix.
    const script = fileURLToPath(new URL("../.github/scripts/release-artifacts.mjs", import.meta.url))
    const output = join(root, "output")
    const env = { ...process.env, GITHUB_OUTPUT: output }
    const ids = new Map<string, string>()
    for (const step of operator.filter((step) => step.uses?.startsWith("actions/upload-artifact") && step.id))
      ids.set(step.id ?? "", String(100 + ids.size))
    const record = operator.find((step) => step.id === "assets")?.run ?? ""
    const capture = spawnSync(
      "bash",
      [
        "-c",
        record
          .replaceAll(".github/scripts/release-artifacts.mjs", '"' + script + '"')
          .replace(/\$\{\{ steps\.([\w-]+)\.outputs\.artifact-id \}\}/g, (_, name) => ids.get(name) ?? ""),
      ],
      { cwd: root, env, encoding: "utf8" },
    )
    expect(capture.status, capture.stderr).toBe(0)
    const outputs = () =>
      Object.fromEntries(
        readFileSync(output, "utf8")
          .trim()
          .split("\n")
          .map((line) => line.split("=")),
      )
    const operatorOutputs = outputs()
    writeFileSync(output, "")
    for (const host of DESKTOP_ENGINE_RELEASE_HOSTS.filter((h) => !h.startsWith("darwin-"))) {
      const asset = desktopEngineReleaseAssetName(host) ?? ""
      const name = "desktop-engine-" + host
      const dir = join(artifacts, name)
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, asset), `hosted ${host}`)
      const windows = host.startsWith("win32-")
      for (const helper of windows ? ["memory-file", "git-job", "engine-trust"] : ["memory-file"]) {
        mkdirSync(join(dir, helper + "-helper-" + host))
        writeFileSync(
          join(dir, helper + "-helper-" + host, "omo-" + helper + "-helper" + (windows ? ".exe" : "")),
          "helper",
        )
      }
      ids.set(name, String(100 + ids.size))
      const result = spawnSync("node", [script, "record", "asset-" + name, ids.get(name) ?? "", name, dir], {
        cwd: root,
        env,
        encoding: "utf8",
      })
      expect(result.status, result.stderr).toBe(0)
    }
    const producers = {
      "operator-darwin": { outputs: operatorOutputs, result: "success" },
      "desktop-engine": { outputs: outputs(), result: "success" },
    }
    writeFileSync(output, "")
    const collect = spawnSync("node", [script, "collect"], {
      cwd: root,
      env: { ...env, PRODUCERS: JSON.stringify(producers), OPERATOR_DARWIN: "verified" },
      encoding: "utf8",
    })
    expect(collect.status, collect.stderr).toBe(0)
    const { ids: requested, records } = outputs()
    const jobs = steps(load("publish.yml"), "release")
    const download = jobs.find((step) => step.name === "Download release-binary and desktop-engine artifacts")
    expect(download?.with).toMatchObject({
      "artifact-ids": `\${{ needs.publish-platform.outputs.asset_ids || '0' }}`,
      "merge-multiple": false,
    })
    const downloads = join(root, download?.with?.path ?? "missing")
    mkdirSync(downloads, { recursive: true })
    for (const [name, id] of ids)
      if (requested.split(",").includes(id)) cpSync(join(artifacts, name), join(downloads, name), { recursive: true })
    expect(readdirSync(downloads)).toHaveLength(10)
    const stageAssets = jobs.find((step) => step.name === "Verify and stage release assets")
    expect(stageAssets?.env?.RECORDS).toBe(`\${{ needs.publish-platform.outputs.asset_records }}`)
    const verify = () =>
      spawnSync(
        "bash",
        ["-c", (stageAssets?.run ?? "").replace(".github/scripts/release-artifacts.mjs", '"' + script + '"')],
        { cwd: root, env: { ...env, RECORDS: records }, encoding: "utf8" },
      )
    const extra = join(downloads, "desktop-engine-darwin-arm64", "memory-file-helper-darwin-arm64", "extra")
    writeFileSync(extra, "unexpected")
    expect(verify().status).toBe(1)
    rmSync(extra)
    const stagedAssets = verify()
    expect(stagedAssets.status, stagedAssets.stderr).toBe(0)
    const release = join(root, ".omo/release-binaries")
    expect(readdirSync(release)).toHaveLength(11)
    expect(readFileSync(join(release, "omo-runtime-capabilities.json"), "utf8")).toBe('{"keychainHandoff":1}\n')
    const lines = readFileSync(writeDesktopEngineChecksums(release), "utf8").trimEnd().split("\n")

    const digests = new Map<string, string>()
    for (const line of lines) {
      const [digest = "", asset = ""] = line.split("  ")
      digests.set(asset, digest)
    }
    expect([...digests.keys()].sort()).toEqual(
      DESKTOP_ENGINE_RELEASE_HOSTS.map((h) => desktopEngineReleaseAssetName(h) ?? "").sort(),
    )
    const manifest = JSON.parse(readFileSync(join(fixture.dir, "operator-darwin-manifest.json"), "utf8")) as {
      sha256: Record<string, string>
    }
    for (const asset of ["senpi-desktop-engine-darwin-arm64", "senpi-desktop-engine-darwin-x64"]) {
      expect({ asset, digest: digests.get(asset) }).toEqual({ asset, digest: manifest.sha256[asset] })
    }
  },
)
