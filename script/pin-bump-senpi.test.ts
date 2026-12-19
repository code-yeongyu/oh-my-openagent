import { afterEach, describe, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { updatePinManifestText, writeRuntimeBuildGolden } from "./pin-bump-senpi.mjs"

const scratch: string[] = []
afterEach(() => {
  for (const path of scratch.splice(0)) rmSync(path, { recursive: true, force: true })
})

describe("REG-016 atomic Senpi pin bump", () => {
  test("updates every CalVer Senpi manifest while preserving unrelated ranges", () => {
    const before =
      JSON.stringify(
        {
          devDependencies: { "@code-yeongyu/senpi": "2026.12.19-12", other: "^1" },
          peerDependencies: { "@code-yeongyu/senpi": "2026.12.19-12" },
        },
        null,
        2,
      ) + "\n"
    const after = updatePinManifestText(before, "2026.12.19-13")
    expect(after).toContain('"@code-yeongyu/senpi": "2026.12.19-13"')
    expect(after).toContain('"other": "^1"')
  })

  test("RED fixture: stale runtime-build.json is corrected by the workflow writer and becomes a commit", () => {
    const root = mkdtempSync(join(tmpdir(), "reg016-runtime-build-"))
    scratch.push(root)
    mkdirSync(join(root, "node_modules/@code-yeongyu/senpi/dist/bundle"), { recursive: true })
    mkdirSync(join(root, "packages/omo-senpi/scripts/qa/fused-equivalence-golden"), { recursive: true })
    writeFileSync(
      join(root, "node_modules/@code-yeongyu/senpi/dist/bundle/runtime-manifest.json"),
      '{"buildId":"fresh-build"}\n',
    )
    writeFileSync(
      join(root, "packages/omo-senpi/scripts/qa/fused-equivalence-golden/runtime-build.json"),
      '{\n "senpi": "2026.12.19-12",\n "buildId": "stale-build"\n}\n',
    )
    writeFileSync(join(root, "package.json"), '{"devDependencies":{"@code-yeongyu/senpi":"2026.12.19-13"}}\n')
    execFileSync("git", ["init", "-q"], { cwd: root })
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "add", "-A"], { cwd: root })
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "stale"], {
      cwd: root,
    })

    const written = writeRuntimeBuildGolden(root, "2026.12.19-13")
    expect(written.buildId).toBe("fresh-build")
    expect(JSON.parse(readFileSync(written.path, "utf8"))).toEqual({ senpi: "2026.12.19-13", buildId: "fresh-build" })
    expect(existsSync(written.path)).toBe(true)

    execFileSync("git", ["add", "-A"], { cwd: root })
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "workflow-fix"], {
      cwd: root,
    })
    expect(
      execFileSync("git", ["show", "--format=", "--name-only", "HEAD"], { cwd: root, encoding: "utf8" }),
    ).toContain("runtime-build.json")
  })

  test("workflow repairs runtime-build before collecting and tests freshness before push", () => {
    const workflow = readFileSync(join(import.meta.dir, "../.github/workflows/pin-bump-goldens.yml"), "utf8")
    expect(workflow).toContain("node script/update-senpi-runtime-build.mjs")
    expect(workflow).toContain("runtime-build.json")
    expect(workflow).toContain("fused-equivalence-golden-freshness.test.mjs")
    expect(workflow).toContain("git push origin")
  })
})
