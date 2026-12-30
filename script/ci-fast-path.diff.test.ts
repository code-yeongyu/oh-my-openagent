import { expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { repoWithChange } from "./fixtures/ci-changed-tree"

const classifier = fileURLToPath(new URL("./ci-fast-path.mjs", import.meta.url))
const branch = 'export const isAix = process.platform === "aix"\n'

function hostedMode(dir: string, head: string, paths: readonly string[], related = false): unknown {
  const stdout = execFileSync(
    "node",
    [
      classifier,
      "--related-tests",
      String(related),
      "--event",
      "pull_request",
      "--message",
      "",
      "--diff-available",
      "true",
      "--merge-parents",
      "2",
    ],
    {
      cwd: dir,
      input: `${paths.join("\0")}\0`,
      encoding: "utf8",
      env: { ...process.env, BASE_SHA: `${head}^`, GITHUB_SHA: head, GITHUB_STEP_SUMMARY: "" },
    },
  )
  return JSON.parse(stdout)
}

test.each([
  [":(top)other.ts", "other.ts"],
  [":(glob)src/**/x.ts", "src/q/x.ts"],
])("hosted ci-mode reads the literal %s rather than the neutral file %s", (path, decoy) => {
  const { dir, head } = repoWithChange(path, branch, decoy)
  expect(hostedMode(dir, head, [path, decoy])).toMatchObject({ macosMatrix: true, windowsMatrix: true })
})

test("hosted ci-mode sees a platform branch even when Git attributes mark the file binary", () => {
  const { dir, head } = repoWithChange("module.ts", branch)
  writeFileSync(join(dir, "module.ts"), branch)
  writeFileSync(join(dir, ".gitattributes"), "*.ts -diff\n")
  expect(hostedMode(dir, head, ["module.ts"])).toMatchObject({ macosMatrix: true, windowsMatrix: true })
})

test("hosted ci-mode selects both platforms when a listed file yields no diff", () => {
  const { dir, head } = repoWithChange("other.ts")
  writeFileSync(join(dir, "module.ts"), branch)
  expect(hostedMode(dir, head, ["module.ts"])).toMatchObject({ macosMatrix: true, windowsMatrix: true })
})

test.each([
  { metadata: { bin: { cli: "cli.js" } }, macos: false, windows: false },
  { metadata: { os: "darwin" }, macos: true, windows: false },
  { metadata: { cpu: ["arm64"] }, macos: true, windows: true },
])("hosted ci-mode follows a newly added Bun package with $metadata", ({ metadata, macos, windows }) => {
  // given a new lockfile with Bun's trailing commas
  const lock = `{"packages":{"tool":["tool@1","",${JSON.stringify(metadata)},"sha512-x"],},}\n`
  const { dir, head } = repoWithChange("bun.lock", lock)
  // when the hosted command reads the literal file from Git
  const mode = hostedMode(dir, head, ["bun.lock"])
  // then only affected platforms run
  expect(mode).toMatchObject({ runTests: true, macosMatrix: macos, windowsMatrix: windows })
})

test("hosted ci-mode runs both platforms when git lists no changed paths", () => {
  const { dir, head } = repoWithChange("empty.ts")
  expect(hostedMode(dir, head, [])).toMatchObject({ runTests: true, macosMatrix: true, windowsMatrix: true })
})

test("hosted ci-mode selects a peer test for a Windows edit, but a global change requires both full suites", () => {
  const { dir, head } = repoWithChange("shell.ts", "export const shell='powershell'\n", "shell.test.ts")
  execFileSync("git", ["checkout", "-q", head, "--", "."], { cwd: dir })
  expect(hostedMode(dir, head, ["shell.ts", "shell.test.ts"], true)).toMatchObject({
    runTests: true,
    macosMatrix: false,
    windowsMatrix: true,
    platformTests: { macos: null, windows: ["shell.test.ts"] },
  })
  expect(hostedMode(dir, head, ["shell.ts", ".github/workflows/ci.yml"], true)).toMatchObject({
    runTests: true,
    macosMatrix: true,
    windowsMatrix: true,
    platformTests: { macos: null, windows: null },
  })
})
