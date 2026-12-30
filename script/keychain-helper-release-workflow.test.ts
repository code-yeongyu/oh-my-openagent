/// <reference types="bun-types" />

import { describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { spawnSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { load } from "js-yaml"
import { KEYCHAIN_HELPER_IDENTIFIER } from "../packages/omo-native/keychain-helper/build"
import { KEYCHAIN_HELPER_RELEASE_ASSET, KEYCHAIN_HELPER_SOURCE } from "./release-keychain-helper-target"
import { runBlock } from "./release-workflow-test-steps"
import {
  SUBPROCESS_TEST_TIMEOUT_MS,
  MATERIAL,
  HELPER_BYTES,
  readWorkflow,
  platformWorkflow,
  workflowSchema,
  jobSteps,
  stepAt,
  bash,
  helperTarball,
  withRoot,
  mode,
} from "./keychain-helper-workflow.test-support"

describe("keychain helper release workflows (#11262)", () => {
  test("every edited workflow parses as YAML into a job graph", () => {
    for (const name of ["publish-platform.yml", "publish.yml", "ci.yml"]) {
      const jobs = workflowSchema.parse(load(readWorkflow(name))).jobs
      expect(Object.keys(jobs).length, name).toBeGreaterThan(0)
    }
  })

  test("darwin-helpers builds the helper keyless; one hosted job signs, notarizes and gates it before upload (#16569)", () => {
    const workflow = workflowSchema.parse(load(platformWorkflow))
    const helpers = workflow.jobs["darwin-helpers"]
    const job = workflow.jobs["sign-keychain-helper"]
    const build = stepAt(jobSteps(platformWorkflow, "darwin-helpers"), "Build universal keychain helper")
    const steps = jobSteps(platformWorkflow, "sign-keychain-helper")
    const check = stepAt(steps, "Refuse helpers that differ from what darwin-helpers built")
    const sign = stepAt(steps, "Sign and notarize keychain helper")
    const verify = stepAt(steps, "Verify keychain helper signature")
    const pack = stepAt(steps, "Package keychain helper artifacts")
    const tarball = stepAt(steps, "Upload keychain helper artifact")
    const asset = stepAt(steps, "Upload keychain helper release asset artifact")

    expect(helpers?.["runs-on"]).toBe("macos-26")
    expect(JSON.stringify(helpers)).not.toContain("secrets.")
    expect(job?.["runs-on"]).toBe("ubuntu-24.04")
    expect(job?.needs).toBe("darwin-helpers")
    // Skipped only when verified operator-built darwin artifacts replace it (#13921).
    expect(helpers?.if).toBe(
      "github.repository == 'code-yeongyu/oh-my-openagent' && github.event_name == 'workflow_dispatch' && inputs.operator_darwin_artifacts == ''",
    )
    expect(job?.if).toBe(
      "github.repository == 'code-yeongyu/oh-my-openagent' && inputs.operator_darwin_artifacts == ''",
    )
    expect(workflow.jobs["build-darwin"]?.needs).toEqual([
      "release-pool",
      "sign-desktop-engine-darwin",
      "sign-keychain-helper",
      "sign-darwin-addons",
      "operator-darwin",
    ])
    expect([check.index, sign.index, verify.index, pack.index, tarball.index, asset.index]).toEqual(
      [check.index, sign.index, verify.index, pack.index, tarball.index, asset.index].slice().sort((a, b) => a - b),
    )
    expect(build.value.run).toBe(
      "bun packages/omo-native/keychain-helper/build.ts --out .omo/darwin-helpers/omo-keychain",
    )
    expect(check.value.run).toContain("sha256sum -c -")
    for (const name of MATERIAL) expect(sign.value.env?.[name]).toBe(`\${{ secrets.${name} }}`)
    expect(sign.value.env?.MACOS_SIGNING_REQUIRED).toBe("true")
    expect(sign.value.run).toBe(
      `bash .github/scripts/rcodesign-sign-and-notarize.sh --identifier ${KEYCHAIN_HELPER_IDENTIFIER} .omo/helpers/omo-keychain`,
    )
    expect(verify.value.if).toBeUndefined()
    expect(verify.value.run).toContain("--notarized --keychain-helper")
    expect(verify.value.run).toContain(`--identifier ${KEYCHAIN_HELPER_IDENTIFIER} .omo/helpers/omo-keychain`)
    expect(tarball.value.with).toMatchObject({
      name: "keychain-helper",
      path: ".omo/keychain-helper/omo-keychain.tar.gz",
      "if-no-files-found": "error",
    })
    expect(asset.value.with).toMatchObject({
      name: `release-binary-omo-keychain`,
      path: `.omo/release-binaries/${KEYCHAIN_HELPER_RELEASE_ASSET}`,
      "if-no-files-found": "error",
    })
  })

  test.skipIf(process.platform === "win32")(
    "packages a mode-preserving tarball and the release asset from the signed file",
    () => {
      withRoot("omo-keychain-pack-", (root) => {
        const signed = join(root, ".omo", "helpers", "omo-keychain")
        mkdirSync(join(root, ".omo", "helpers"), { recursive: true })
        writeFileSync(signed, HELPER_BYTES)
        chmodSync(signed, 0o644)
        const result = bash(
          runBlock(
            platformWorkflow,
            "      - name: Package keychain helper artifacts\n",
            "      - name: Record keychain archive digest\n",
          ),
          root,
          {},
        )
        expect(result.status, String(result.stderr)).toBe(0)

        const extracted = join(root, "extracted")
        mkdirSync(extracted)
        expect(
          spawnSync("tar", ["-xzpf", join(root, ".omo/keychain-helper/omo-keychain.tar.gz"), "-C", extracted]).status,
        ).toBe(0)
        expect(mode(join(extracted, "omo-keychain"))).toBe(0o755)
        expect(readFileSync(join(root, ".omo/release-binaries", KEYCHAIN_HELPER_RELEASE_ASSET), "utf8")).toBe(
          HELPER_BYTES,
        )
      })
    },
    SUBPROCESS_TEST_TIMEOUT_MS,
  )

  test.skipIf(process.platform === "win32")(
    "darwin build legs stage the helper for the compiled payload and the platform package before both builds",
    () => {
      const steps = jobSteps(platformWorkflow, "build")
      const launcher = stepAt(steps, "Build launcher")
      const download = stepAt(steps, "Download keychain helper")
      const stage = stepAt(steps, "Stage keychain helper")
      const compile = stepAt(steps, "Build release binary")
      const compress = stepAt(steps, "Compress binary")
      const darwinGate =
        "startsWith(matrix.platform, 'darwin-') && (steps.release-assets.outputs.binary_exists != 'true' || steps.check.outputs.skip != 'true')"

      expect(launcher.index).toBeLessThan(download.index)
      expect(download.index).toBeLessThan(stage.index)
      expect(stage.index).toBeLessThan(compile.index)
      expect(stage.index).toBeLessThan(compress.index)
      expect(download.value.if).toBe(darwinGate)
      expect(stage.value.if).toBe(darwinGate)
      expect(platformWorkflow).toContain(
        `KEYCHAIN_ID: \${{ needs.sign-keychain-helper.outputs.keychain_id || needs.operator-darwin.outputs.keychain_id }}`,
      )
      expect(platformWorkflow).toContain(
        `KEYCHAIN_SHA256: \${{ needs.sign-keychain-helper.outputs.keychain_sha256 || needs.operator-darwin.outputs.keychain_sha256 }}`,
      )
      expect(download.value.with).toEqual({
        "artifact-ids": `\${{ env.KEYCHAIN_ID || '0' }}`,
        "merge-multiple": true,
        path: ".omo/keychain-helper",
      })

      const script = runBlock(
        platformWorkflow,
        "      - name: Stage keychain helper\n",
        "      - name: Build release binary\n",
      )
      for (const packageSkip of ["false", "true"]) {
        withRoot("omo-keychain-stage-", (root) => {
          helperTarball(root)
          const result = bash(script, root, {
            PLATFORM: "darwin-arm64",
            PACKAGE_SKIP: packageSkip,
            KEYCHAIN_SHA256: createHash("sha256")
              .update(readFileSync(join(root, ".omo/keychain-helper/omo-keychain.tar.gz")))
              .digest("hex"),
          })
          expect(result.status, String(result.stderr)).toBe(0)
          expect(mode(join(root, KEYCHAIN_HELPER_SOURCE))).toBe(0o755)
          const packaged = join(root, "packages/oh-my-opencode-darwin-arm64/bin/omo-keychain")
          expect(existsSync(packaged)).toBe(packageSkip === "false")
          if (packageSkip === "false") {
            expect(mode(packaged)).toBe(0o755)
            expect(readFileSync(packaged, "utf8")).toBe(HELPER_BYTES)
          }
        })
      }
    },
    SUBPROCESS_TEST_TIMEOUT_MS,
  )

  test("darwin-smoke checks the signed binary's provisioned helper against its requirement", () => {
    const smoke =
      stepAt(jobSteps(platformWorkflow, "darwin-smoke"), "Smoke the signed darwin-arm64 release binary").value.run ?? ""
    const provisioned = smoke.indexOf(`test -f "\${HOME}/.omo/binary-runtime/\${OMO_AI_VERSION}/omo"`)
    const helper = smoke.indexOf(`helper="\${HOME}/.omo/binary-runtime/\${OMO_AI_VERSION}/omo-keychain"`)
    const verify = smoke.indexOf('bun script/keychain-helper-release.ts verify "$helper"')
    expect(provisioned).toBeGreaterThan(smoke.indexOf('actual="$("$BIN" --version)"'))
    expect(helper).toBeGreaterThan(provisioned)
    expect(verify).toBeGreaterThan(helper)
  })
})
