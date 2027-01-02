import { expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { z } from "zod"
import { POSIX_WORKFLOW_ONLY } from "./fixtures/workflow-shell"
import { removeTempRoot } from "./remove-temp-root"

const CAPABILITIES = "omo-runtime-capabilities.json"
const CAPABILITIES_BYTES = '{"keychainHandoff":1}\n'

const workflow = z
  .object({
    jobs: z.object({
      "attest-darwin": z.object({
        steps: z.array(z.object({ id: z.string().optional(), run: z.string().optional() })),
      }),
    }),
  })
  .parse(Bun.YAML.parse(readFileSync(new URL("../.github/workflows/publish-platform.yml", import.meta.url), "utf8")))

const sha = (bytes: string | Uint8Array) => createHash("sha256").update(bytes).digest("hex")

test.skipIf(POSIX_WORKFLOW_ONLY)(
  "#given all hosted Darwin legs #then the attester checks both sides of signing before emitting any subjects",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "darwin-attestation-"))
    try {
      // given a helper, two engines and every CLI built during this run
      const put = async (path: string, bytes: string | Uint8Array) => {
        await Bun.write(join(root, "inputs", path), bytes)
        return sha(bytes)
      }
      const helper = await new Bun.Archive({ "./omo-keychain": "helper" }).bytes()
      const engines: Record<string, string> = {}
      const sums: string[] = []
      for (const host of ["darwin-arm64", "darwin-x64"]) {
        const engine = "senpi-desktop-engine-" + host
        engines[engine] = host
        for (const name of [
          engine,
          "engine-trust-helper-" + host + "/omo-engine-trust-helper",
          "memory-file-helper-" + host + "/omo-memory-file-helper",
        ]) {
          const path = "desktop-engine-" + host + "/" + name
          sums.push((await put(path, "signed " + name)) + "  " + path)
        }
      }
      const key = "release-binary-omo-keychain/omo-keychain-darwin-universal"
      const out = join(root, "outputs")
      const env: Record<string, string> = {
        GITHUB_OUTPUT: out,
        HELPERS: await put("darwin-helpers-unsigned/darwin-helpers-unsigned.tar", helper),
        KEYCHAIN: sha("helper"),
        ENGINES: await put(
          "unsigned-desktop-engine-darwin/desktop-engine-darwin-unsigned.tar",
          await new Bun.Archive(engines).bytes(),
        ),
        ENGINE_ARM64: sha("darwin-arm64"),
        ENGINE_X64: sha("darwin-x64"),
        SIGNED_ENGINES: sums.join("\n"),
        SIGNED_KEYCHAIN: await put(key, "signed helper"),
        CLI_ARM64: "",
        CLI_X64: "",
        CLI_BASELINE: "",
        SIGNED_CLI: "",
        CAPABILITIES_ARM64: "",
        CAPABILITIES_X64: "",
        CAPABILITIES_BASELINE: "",
      }
      const cliFiles = ["darwin-arm64", "darwin-x64", "darwin-x64-baseline"]
      const cliKeys = { "darwin-arm64": "CLI_ARM64", "darwin-x64": "CLI_X64", "darwin-x64-baseline": "CLI_BASELINE" }
      const capabilityKeys = {
        "darwin-arm64": "CAPABILITIES_ARM64",
        "darwin-x64": "CAPABILITIES_X64",
        "darwin-x64-baseline": "CAPABILITIES_BASELINE",
      }
      const signedCli: string[] = []
      for (const arch of cliFiles) {
        const cli = "omo-" + arch
        const unsignedDir = "unsigned-release-binary-" + arch
        const signedDir = "release-binary-" + arch
        env[cliKeys[arch as keyof typeof cliKeys]] = await put(unsignedDir + "/" + cli, "build " + arch)
        env[capabilityKeys[arch as keyof typeof capabilityKeys]] = sha(CAPABILITIES_BYTES)
        signedCli.push((await put(signedDir + "/" + cli, "signed " + arch)) + "  " + cli)
        await put(unsignedDir + "/" + CAPABILITIES, CAPABILITIES_BYTES)
        await put(signedDir + "/" + CAPABILITIES, CAPABILITIES_BYTES)
      }
      env.SIGNED_CLI = signedCli.join("\n")

      // when the workflow reads the downloaded data with only the producer outputs
      const check = workflow.jobs["attest-darwin"].steps.find((step) => step.id === "checked")?.run
      if (!check) throw new Error("missing attestation check")
      const run = (change: Partial<typeof env>) => {
        rmSync(join(root, "unsigned"), { recursive: true, force: true })
        return spawnSync(process.platform === "win32" ? "python" : "python3", ["-I", "-"], {
          cwd: root,
          env: { ...process.env, ...env, ...change },
          input: check.split("\n").slice(1, -2).join("\n"),
          encoding: "utf8",
        })
      }

      // then missing outputs, mismatches and unexpected downloads all fail before either attestation
      for (const field of [
        "HELPERS",
        "KEYCHAIN",
        "ENGINES",
        "ENGINE_X64",
        "SIGNED_ENGINES",
        "SIGNED_KEYCHAIN",
        "CLI_ARM64",
        "SIGNED_CLI",
        "CAPABILITIES_ARM64",
      ]) {
        const rejected = run({ [field]: "" })
        expect(rejected.status, field).not.toBe(0)
        expect(rejected.stderr).toMatch(/mismatch|Missing regular file|Unexpected Darwin inputs/)
        expect(existsSync(out)).toBe(false)
      }
      // a leg that delivered neither a digest nor files is missing, not skipped
      for (const arch of cliFiles) {
        const dirs = ["unsigned-release-binary-" + arch, "release-binary-" + arch]
        for (const dir of dirs) renameSync(join(root, "inputs", dir), join(root, dir))
        const signed = signedCli.filter((line) => !line.endsWith("  omo-" + arch)).join("\n")
        const absent = run({
          [cliKeys[arch as keyof typeof cliKeys]]: "",
          [capabilityKeys[arch as keyof typeof capabilityKeys]]: "",
          SIGNED_CLI: signed,
        })
        expect(absent.status, arch).not.toBe(0)
        expect(absent.stderr).toContain("Missing regular file")
        for (const dir of dirs) renameSync(join(root, dir), join(root, "inputs", dir))
      }
      await put(key, "changed")
      expect(run({}).stderr).toContain("Digest mismatch")
      await put(key, "signed helper")
      await put("release-binary-darwin-arm64/SHA256SUMS", "extra")
      expect(run({}).stderr).toContain("Unexpected Darwin inputs")
      rmSync(join(root, "inputs/release-binary-darwin-arm64/SHA256SUMS"))
      const result = run({})
      expect(result.status, result.stderr).toBe(0)
      expect(readFileSync(out, "utf8").trim().replaceAll("\\", "/").split("\n")).toEqual([
        "unsigned<<EOF",
        "unsigned/omo-keychain",
        "unsigned/senpi-desktop-engine-darwin-arm64",
        "unsigned/senpi-desktop-engine-darwin-x64",
        "inputs/unsigned-release-binary-darwin-arm64/omo-darwin-arm64",
        "inputs/unsigned-release-binary-darwin-x64/omo-darwin-x64",
        "inputs/unsigned-release-binary-darwin-x64-baseline/omo-darwin-x64-baseline",
        "EOF",
        "signed<<EOF",
        "inputs/" + key,
        "inputs/desktop-engine-darwin-arm64/senpi-desktop-engine-darwin-arm64",
        "inputs/desktop-engine-darwin-x64/senpi-desktop-engine-darwin-x64",
        "inputs/release-binary-darwin-arm64/omo-darwin-arm64",
        "inputs/release-binary-darwin-x64/omo-darwin-x64",
        "inputs/release-binary-darwin-x64-baseline/omo-darwin-x64-baseline",
        "EOF",
      ])

      // The producer's capability digest must match even when the bytes equal the contract literal.
      const wrongCapabilityDigest = run({ CAPABILITIES_ARM64: sha("other capability") })
      expect(wrongCapabilityDigest.status).not.toBe(0)
      expect(wrongCapabilityDigest.stderr).toContain("Digest mismatch")

      // Either CLI artifact must carry the exact capability contract as a regular file.
      for (const dir of [
        "unsigned-release-binary-darwin-arm64",
        "release-binary-darwin-arm64",
        "unsigned-release-binary-darwin-x64",
        "release-binary-darwin-x64",
        "unsigned-release-binary-darwin-x64-baseline",
        "release-binary-darwin-x64-baseline",
      ]) {
        const capability = join(root, "inputs", dir, CAPABILITIES)
        rmSync(capability)
        const missing = run({})
        expect(missing.status, dir).not.toBe(0)
        expect(missing.stderr).toContain("Missing regular file")
        await put(dir + "/" + CAPABILITIES, '{"keychainHandoff":2}\n')
        expect(run({}).status, dir).not.toBe(0)
        rmSync(capability)
        mkdirSync(capability)
        expect(run({}).status, dir).not.toBe(0)
        rmSync(capability, { recursive: true })
        const target = join(root, "capability-target")
        writeCapabilities(target)
        symlinkSync(target, capability)
        expect(run({}).status, dir).not.toBe(0)
        rmSync(capability)
        await put(dir + "/" + CAPABILITIES, CAPABILITIES_BYTES)
      }
    } finally {
      removeTempRoot(root)
    }
  },
)

function writeCapabilities(path: string) {
  writeFileSync(path, CAPABILITIES_BYTES)
}
