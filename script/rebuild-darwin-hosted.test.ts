import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { z } from "zod"
import { verifyEmbeddedAddons } from "../.github/scripts/rebuild-darwin-addons"
import { buildRuntimeManifest, runtimeManifestFileContent } from "./build-omo-binary"
import { removeTempRoot } from "./remove-temp-root"
import { readWorkflow } from "./reusable-workflow.test-support"

const step = z.looseObject({
  id: z.string().optional(),
  uses: z.string().optional(),
  with: z.record(z.string(), z.unknown()).optional(),
  run: z.string().optional(),
})
const job = z.looseObject({ "runs-on": z.string(), steps: z.array(step) })
const workflow = z
  .looseObject({ jobs: z.record(z.string(), job) })
  .parse(Bun.YAML.parse(readWorkflow("rebuild-darwin-hosted.yml")))
const { jobs } = workflow
const posixBashTest = test.skipIf(process.platform === "win32")

function runGate(cwd: string, jobName: string, id: string, env: Record<string, string>) {
  const gate = jobs[jobName].steps.find((step) => step.id === id)
  if (!gate?.run || gate.shell !== "python3 -I {0}") throw new Error(`Missing Python gate ${jobName}/${id}`)
  const output = join(cwd, "outputs")
  rmSync(output, { force: true })
  const result = spawnSync(process.platform === "win32" ? "python" : "python3", ["-I", "-"], {
    cwd,
    env: { ...process.env, ...env, GITHUB_OUTPUT: output },
    input: gate.run,
    encoding: "utf8",
  })
  if (result.error) throw result.error
  const values = existsSync(output) ? readFileSync(output, "utf8").replaceAll("\r\n", "\n") : ""
  return { status: result.status, error: result.stderr, output: values }
}

describe("#given the hosted Darwin rebuild", () => {
  test("#then every job runs on a fixed GitHub-hosted image and only the isolated attester gets OIDC", () => {
    expect(workflow.on).toEqual({ workflow_dispatch: null })
    expect(workflow.permissions).toEqual({})
    expect(Object.keys(jobs).filter((name) => !jobs[name].needs)).toEqual(["validate"])
    for (const [name, job] of Object.entries(jobs)) {
      expect(["ubuntu-24.04", "macos-26"], name).toContain(job["runs-on"])
      expect(job.permissions, name).toEqual(
        name === "attest" ? { contents: "read", "id-token": "write", attestations: "write" } : { contents: "read" },
      )
      if (!["sign-helpers", "sign-engine"].includes(name)) expect(JSON.stringify(job)).not.toMatch(/\bsecrets\b/i)
      for (const { uses, with: inputs } of job.steps) {
        if (!uses) continue
        const action = uses.split("@")[0]
        expect(action).not.toBe("actions/cache")
        if (action === "oven-sh/setup-bun") expect(inputs?.["no-cache"]).toBe(true)
        if (action === "actions/checkout") {
          expect(name).not.toBe("attest")
          expect(inputs).toMatchObject({ ref: "${{ github.sha }}", "persist-credentials": false })
        }
      }
    }
  })

  test("#then every job stops at its first step unless its runner is GitHub-hosted", () => {
    const [first] = jobs.validate.steps
    expect(first.env).toEqual({ RUNNER_KIND: "${{ runner.environment }}" })
    for (const [name, job] of Object.entries(jobs)) expect(job.steps[0], name).toEqual(first)
  })

  posixBashTest("#when that first step runs #then only a GitHub-hosted runner passes", () => {
    const [first] = jobs.validate.steps
    for (const [kind, status] of [
      ["github-hosted", 0],
      ["self-hosted", 1],
      ["", 1],
    ] as const) {
      const run = spawnSync("bash", ["-e", "-c", first.run ?? ""], { env: { ...process.env, RUNNER_KIND: kind } })
      expect(run.status, kind).toBe(status)
    }
  })

  test("#when dispatched #then only a numeric tag matching both package versions at the dispatch commit passes", () => {
    const root = mkdtempSync(join(tmpdir(), "darwin-tag-"))
    try {
      mkdirSync(join(root, "packages/omo-native"), { recursive: true })
      const native = join(root, "packages/omo-native/package.json")
      const stamp = JSON.stringify({ version: "5.1.2" })
      writeFileSync(join(root, "package.json"), stamp)
      writeFileSync(native, stamp)
      const run = (ref: string, commit = "a".repeat(40)) =>
        runGate(root, "validate", "tag", {
          GITHUB_REF: ref,
          GITHUB_REPOSITORY: "code-yeongyu/oh-my-openagent",
          GITHUB_SHA: "a".repeat(40),
          CHECKOUT_SHA: commit,
        })
      const tag = "refs/tags/v5.1.2"
      expect(run(tag)).toEqual({ status: 0, error: "", output: "version=5.1.2\n" })
      for (const ref of [
        "refs/heads/v5.1.2",
        "refs/heads/dev",
        "refs/tags/5.1.2",
        tag + "-beta.1",
        tag + ".0",
        tag + "3",
      ])
        expect(run(ref)).toMatchObject({ status: 1, output: "" })
      expect(run(tag, "b".repeat(40))).toMatchObject({ status: 1, output: "" })
      writeFileSync(native, JSON.stringify({ version: "5.1.3" }))
      expect(run(tag)).toMatchObject({ status: 1, output: "" })
      expect(run("refs/tags/v5.1.3")).toMatchObject({ status: 1, output: "" })
    } finally {
      removeTempRoot(root)
    }
  })

  test("#then the attester takes the build output and checks the only subject before signing provenance", () => {
    const { build, attest } = jobs
    expect(build.outputs).toMatchObject({ sha256: "${{ steps.digest.outputs.sha256 }}" })
    expect(attest.needs).toContain("build")
    const [, download, check, provenance] = attest.steps
    expect(download.with).toEqual({ name: "omo-darwin-arm64", path: "program" })
    expect(check).toMatchObject({ id: "checked", env: { EXPECTED: "${{ needs.build.outputs.sha256 }}" } })
    expect(provenance.uses).toStartWith("actions/attest-build-provenance@")
    expect(provenance.with).toEqual({ "subject-path": "program/omo-darwin-arm64", "create-storage-record": false })
    const root = mkdtempSync(join(tmpdir(), "darwin-attest-"))
    try {
      const file = join(root, "program/omo-darwin-arm64")
      mkdirSync(join(root, "program"))
      const digest = createHash("sha256").update("program").digest("hex")
      const run = (expected = digest) => runGate(root, "attest", "checked", { EXPECTED: expected })
      const rejected = { status: 1, output: "" }
      expect(run()).toMatchObject(rejected)
      writeFileSync(file, "program")
      expect(run()).toEqual({ status: 0, error: "", output: `sha256=${digest}\nsize=7\n` })
      expect(run("")).toMatchObject(rejected)
      expect(run("0".repeat(64))).toMatchObject(rejected)
      writeFileSync(file, "changed")
      expect(run()).toMatchObject(rejected)
      writeFileSync(file, "program")
      writeFileSync(join(root, "program/.extra"), "")
      expect(run()).toMatchObject(rejected)
    } finally {
      removeTempRoot(root)
    }
  })

  test("#then the embedded manifest and bytes must match the signed add-ons including the x64 TUI copy", async () => {
    const root = mkdtempSync(join(tmpdir(), "darwin-addons-"))
    try {
      const paths = [
        "native/prebuilds/darwin-arm64/senpi_grep.darwin-arm64.node",
        "native/prebuilds/darwin-arm64/senpi_pty.darwin-arm64.node",
        "native/darwin/prebuilds/darwin-arm64/darwin-platform.node",
        "native/darwin/prebuilds/darwin-x64/darwin-platform.node",
      ]
      for (const path of paths) await Bun.write(join(root, path), "signed " + path)
      const manifest = await buildRuntimeManifest(root, { omoAiVersion: "5.1.2", enginePin: "1.0.0" })
      const program = (entries = manifest.entries, files = paths) =>
        Buffer.concat([
          Buffer.from(runtimeManifestFileContent({ ...manifest, entries }, "darwin-arm64")),
          ...files.map((path) => readFileSync(join(root, path))),
        ])
      const original = program()
      expect(() => verifyEmbeddedAddons(original, root)).not.toThrow()
      expect(() => verifyEmbeddedAddons(program(manifest.entries.slice(1)), root)).toThrow("Missing")
      expect(() => verifyEmbeddedAddons(program([...manifest.entries, manifest.entries[0]]), root)).toThrow(
        "Unexpected",
      )
      expect(() => verifyEmbeddedAddons(program(manifest.entries, paths.slice(0, 3)), root)).toThrow("differs")
      writeFileSync(join(root, paths[3]), "different")
      expect(() => verifyEmbeddedAddons(original, root)).toThrow("differs")
    } finally {
      removeTempRoot(root)
    }
  })
})
