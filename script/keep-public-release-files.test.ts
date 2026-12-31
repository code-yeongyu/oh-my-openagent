import { afterEach, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { runBlock } from "./release-workflow-test-steps"

const script = join(import.meta.dir, "../.github/scripts/keep-public-release-files.mjs")
const RELEASE = "repos/code-yeongyu/oh-my-openagent/releases/"
const digest = (bytes: string) => "sha256:" + createHash("sha256").update(bytes).digest("hex")
const asset = (name: string, bytes: string, more = {}) => ({ name, state: "uploaded", digest: digest(bytes), ...more })
const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

// The stand-in knows GitHub's two real addresses only: the release by tag, and the assets by the release's id.
function check(files: Record<string, string>, pages: unknown, answers: Record<string, unknown> = {}, exit = "0") {
  const root = mkdtempSync(join(tmpdir(), "public-release-files-"))
  roots.push(root)
  const upload = join(root, "files")
  mkdirSync(upload)
  for (const [name, bytes] of Object.entries(files)) writeFileSync(join(upload, name), bytes)
  const known = { [RELEASE + "tags/v5.1.207"]: { id: 42 }, [RELEASE + "42/assets?per_page=100"]: pages, ...answers }
  writeFileSync(join(root, "answers.json"), JSON.stringify(known))
  writeFileSync(
    join(root, "gh"),
    `#!/usr/bin/env node
const known = JSON.parse(require("node:fs").readFileSync("${root}/answers.json", "utf8"))
const answer = known[process.argv.at(-1)]
if (answer === "hangs") setInterval(() => {}, 1000)
else {
if (answer === undefined) { console.error("gh: Not Found (HTTP 404)"); process.exit(1) }
process.stdout.write(typeof answer === "string" ? answer : JSON.stringify(answer))
process.exitCode = Number(process.env.GH_EXIT ?? 0)
}
`,
  )
  chmodSync(join(root, "gh"), 0o755)
  return spawnSync("node", [script, "v5.1.207", upload], {
    encoding: "utf8",
    env: {
      GH_EXIT: exit,
      PUBLIC_FILE_TIMEOUT_SECONDS: "1",
      ...process.env,
      PATH: `${root}:${process.env.PATH ?? ""}`,
      GITHUB_REPOSITORY: "code-yeongyu/oh-my-openagent",
    },
  })
}

describe.skipIf(process.platform === "win32")("keep-public-release-files.mjs", () => {
  const files = { "omo-linux-x64": "program", SHA256SUMS: "list" }
  const same = [asset("omo-linux-x64", "program"), asset("SHA256SUMS", "list")]

  test("passes on a release that carries no file yet, and next to files this run does not upload", () => {
    expect(check(files, [[]]).status).toBe(0)
    expect(check(files, [[asset("other", "x", { digest: null })]]).status).toBe(0)
  })

  test("passes when the public files have the same bytes", () => {
    const result = check(files, [same])
    expect(result.status, result.stderr).toBe(0)
  })

  test("refuses other bytes, names every such file and says how to go on", () => {
    const result = check({ "omo-linux-x64": "new", SHA256SUMS: "new" }, [same])
    expect(result.status).toBe(1)
    expect(result.stderr).toContain("omo-linux-x64")
    expect(result.stderr).toContain("SHA256SUMS")
    expect(result.stderr).toContain("Re-run failed jobs")
  })

  test("reads every page", () => {
    expect(check(files, [[asset("other", "x")], [asset("omo-linux-x64", "public")]]).status).toBe(1)
  })

  test("reads the public file itself when GitHub states no checksum", () => {
    const pages = [[asset("omo-linux-x64", "program", { id: 7, digest: null })]]
    const same = check(files, pages, { [RELEASE + "assets/7"]: "program" })
    expect(same.status, same.stderr).toBe(0)
    expect(check(files, pages, { [RELEASE + "assets/7"]: "public" }).stderr).toContain("other bytes")
  })

  test("replaces what an interrupted upload left behind", () => {
    expect(check(files, [[asset("omo-linux-x64", "", { state: "starter", digest: null })]]).status).toBe(0)
  })

  test("refuses when the public side cannot be read", () => {
    const list = RELEASE + "42/assets?per_page=100"
    const unstated = asset("omo-linux-x64", "program", { id: 7, digest: null })
    expect(check(files, [[unstated]]).stderr).toContain("could not be read")
    expect(check(files, [[{ ...unstated, id: undefined }]]).stderr).toContain("could not be read")
    expect(check(files, [[unstated]], { [RELEASE + "assets/7"]: "hangs" }).stderr).toContain("could not be read")
    expect(check(files, [same], {}, "1").status).toBe(1)
    expect(check(files, [same], { [RELEASE + "tags/v5.1.207"]: { id: "42" } }).status).toBe(1)
    expect(check(files, [[same[0], same[0]]]).status).toBe(1)
    for (const answer of [[], {}, [{}], "", "<html>"]) expect(check(files, answer).status).toBe(1)
    expect(check(files, [same], { [RELEASE + "tags/v5.1.207"]: {} }).status).toBe(1)
    expect(check(files, [same], { [list]: undefined }).status).toBe(1)
    expect(check(files, [same], { [RELEASE + "tags/v5.1.207"]: undefined }).status).toBe(1)
  })
})

test("the release job compares the files right before it uploads them, in the same step", () => {
  const workflow = readFileSync(new URL("../.github/workflows/publish.yml", import.meta.url), "utf8")
  const upload = runBlock(workflow, "      - name: Upload release assets\n", "      - name: Verify uploaded assets\n")
  expect(upload).toMatch(
    /^ *node \.github\/scripts\/keep-public-release-files\.mjs "v\$\{VERSION\}" \.omo\/release-binaries\n *gh release upload /m,
  )
})
