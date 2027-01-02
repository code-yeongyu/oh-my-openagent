import { afterEach, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { runBlock } from "./release-workflow-test-steps"

const script = join(import.meta.dir, "../.github/scripts/upload-release-files.mjs")
const digest = (bytes: string) => "sha256:" + createHash("sha256").update(bytes).digest("hex")
type Asset = { id: number; name: string; state: string; digest: string | null; bytes: string }
const asset = (id: number, name: string, bytes: string, more: Partial<Asset> = {}): Asset => ({
  id,
  name,
  state: "uploaded",
  digest: digest(bytes),
  bytes,
  ...more,
})
type World = {
  assets: Asset[]
  /** What another run puts on the release right before this run's upload. */
  meanwhile?: Asset[]
  /** Uploads that end after their first file, like a 503 in the middle. */
  broken?: number
  /** Uploads that never end after their first file. */
  hanging?: number
  /** gh reports success although only the first file arrived. */
  lost?: boolean
  /** An answer of GitHub by address, instead of the real one. */
  answers?: Record<string, string>
  pageSize?: number
}
const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

// Behaves like gh 2.102: the release hangs on its id, upload refuses a taken name without --clobber and deletes it with.
const GH = `#!/usr/bin/env node
const fs = require("node:fs"), path = require("node:path"), crypto = require("node:crypto")
const file = __dirname + "/world.json", world = JSON.parse(fs.readFileSync(file, "utf8")), args = process.argv.slice(2)
const save = () => fs.writeFileSync(file, JSON.stringify(world))
const stop = (text) => { save(); console.error(text); process.exit(1) }
const releases = "repos/code-yeongyu/oh-my-openagent/releases/", at = args.at(-1)
world.calls.push(args.join(" "))
if (args[0] === "api") {
  const answer = world.answers?.[at]
  if (answer === "hangs") { save(); setInterval(() => {}, 1000) }
  else if (answer?.startsWith("fails ")) { process.stdout.write(answer.slice(6)); stop("HTTP 502") }
  else if (answer !== undefined) { save(); process.stdout.write(answer) }
  else if (at === releases + "tags/v5.1.207") { save(); process.stdout.write('{"id":42}') }
  else if (at === releases + "42/assets?per_page=100") {
    const pages = [], size = world.pageSize ?? 100
    for (let i = 0; i === 0 || i < world.assets.length; i += size)
      pages.push(world.assets.slice(i, i + size).map(({ bytes, ...rest }) => rest))
    save(); process.stdout.write(JSON.stringify(pages))
  } else {
    const found = world.assets.find((asset) => at === releases + "assets/" + asset.id)
    if (!found) stop("gh: Not Found (HTTP 404)")
    if (args.includes("DELETE")) world.assets = world.assets.filter((asset) => asset !== found)
    else process.stdout.write(found.bytes)
    save()
  }
} else if (args.slice(0, 3).join(" ") === "release upload v5.1.207") {
  world.assets.push(...(world.meanwhile ?? [])); world.meanwhile = []
  const names = args.slice(3).filter((arg) => arg !== "--clobber")
  const taken = world.assets.filter((asset) => names.some((name) => path.basename(name) === asset.name))
  if (taken.length && !args.includes("--clobber")) stop("asset under the same name already exists")
  world.assets = world.assets.filter((asset) => !taken.includes(asset))
  names.forEach((name, index) => {
    if (index && world.broken) { world.broken -= 1; stop("HTTP 503") }
    if (index && world.lost) return
    if (index && world.hanging) { world.hanging -= 1; save(); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30000) }
    const bytes = fs.readFileSync(name, "utf8")
    const digest = "sha256:" + crypto.createHash("sha256").update(bytes).digest("hex")
    world.assets.push({ id: 1000 + world.calls.length * 10 + index, name: path.basename(name), state: "uploaded", digest, bytes })
  })
  world.lost = false
  save()
} else stop("unexpected: " + args.join(" "))
`

const files = { "omo-linux-x64": "program", "omo-windows-x64.exe": "windows", SHA256SUMS: "list" }
function upload(world: World, local: Record<string, string> = files) {
  const root = mkdtempSync(join(tmpdir(), "upload-release-files-"))
  roots.push(root)
  mkdirSync(join(root, "files"))
  const paths = Object.entries(local).map(([name, bytes]) => {
    writeFileSync(join(root, "files", name), bytes)
    return join(root, "files", name)
  })
  writeFileSync(join(root, "world.json"), JSON.stringify({ ...world, calls: [] }))
  writeFileSync(join(root, "gh"), GH)
  chmodSync(join(root, "gh"), 0o755)
  const { status, stderr } = spawnSync("node", [script, "v5.1.207", ...paths], {
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${root}:${process.env.PATH ?? ""}`,
      GITHUB_REPOSITORY: "code-yeongyu/oh-my-openagent",
      GITHUB_ANSWER_TIMEOUT_SECONDS: "2",
      PUBLIC_FILE_TIMEOUT_SECONDS: "2",
      UPLOAD_TIMEOUT_SECONDS: "2",
    },
  })
  const after: { assets: Asset[]; calls: string[] } = JSON.parse(readFileSync(join(root, "world.json"), "utf8"))
  const uploads = after.calls.filter((call) => call.startsWith("release upload"))
  return { status, stderr, uploads, calls: after.calls, assets: after.assets }
}
const bytesOf = (assets: Asset[]) => Object.fromEntries(assets.map(({ name, bytes }) => [name, bytes]))

describe.skipIf(process.platform === "win32")("upload-release-files.mjs", () => {
  test("a first run uploads every file", () => {
    const run = upload({ assets: [] })
    expect(run.status, run.stderr).toBe(0)
    expect(bytesOf(run.assets)).toEqual(files)
  })

  test("a second run with the same bytes touches nothing", () => {
    const assets = Object.entries(files).map(([name, bytes], index) => asset(index + 1, name, bytes))
    const run = upload({ assets })
    expect(run.status, run.stderr).toBe(0)
    expect(run.uploads).toEqual([])
    expect(run.assets).toEqual(assets)
  })

  test("a run that broke off is completed, and the files that were already public stay the same ones", () => {
    const run = upload({ assets: [asset(1, "omo-linux-x64", "program")], broken: 1 })
    expect(run.status, run.stderr).toBe(0)
    expect(bytesOf(run.assets)).toEqual(files)
    expect(run.assets.find((found) => found.name === "omo-linux-x64")?.id).toBe(1)
    expect(run.calls.join("\n")).not.toMatch(/clobber|DELETE/)
  })

  test("other bytes stop the run before anything changes, on every page of the list", () => {
    const assets = [asset(1, "other", "x"), asset(2, "SHA256SUMS", "public"), asset(3, "omo-linux-x64", "public")]
    const run = upload({ assets, pageSize: 1 })
    expect(run.status).toBe(1)
    expect(run.stderr).toContain("omo-linux-x64")
    expect(run.stderr).toContain("SHA256SUMS")
    expect(run.stderr).toContain("new version")
    expect(run.uploads).toEqual([])
    expect(run.assets).toEqual(assets)
  })

  test("a file that became public in the meantime is compared, never replaced", () => {
    const same = upload({ assets: [], meanwhile: [asset(7, "omo-linux-x64", "program")] })
    expect(same.status, same.stderr).toBe(0)
    expect(same.assets.find((found) => found.id === 7)?.bytes).toBe("program")
    const other = upload({ assets: [], meanwhile: [asset(7, "omo-linux-x64", "other")] })
    expect(other.status).toBe(1)
    expect(other.assets.find((found) => found.id === 7)?.bytes).toBe("other")
  })

  test("the leftover of an interrupted upload is removed by its id", () => {
    const starter = asset(5, "omo-linux-x64", "", { state: "starter", digest: null })
    const run = upload({ assets: [starter, asset(6, "other", "x")] })
    expect(run.status, run.stderr).toBe(0)
    expect(run.calls.filter((call) => call.includes("DELETE"))).toEqual([
      "api -X DELETE repos/code-yeongyu/oh-my-openagent/releases/assets/5",
    ])
    expect(bytesOf(run.assets)).toEqual({ ...files, other: "x" })
  })

  test("without a stated checksum the public file itself is read", () => {
    const unstated = asset(8, "omo-linux-x64", "program", { digest: null })
    const run = upload({ assets: [unstated] })
    expect(run.status, run.stderr).toBe(0)
    expect(run.assets[0]).toEqual(unstated)
    expect(upload({ assets: [asset(8, "omo-linux-x64", "public", { digest: null })] }).stderr).toContain("other bytes")
    const answers = { "repos/code-yeongyu/oh-my-openagent/releases/assets/8": "hangs" }
    const hanging = upload({ assets: [unstated], answers })
    expect(hanging.stderr).toContain("could not be read")
    expect(hanging.uploads).toEqual([])
  })

  test("nothing is uploaded when the release cannot be read", () => {
    const release = "repos/code-yeongyu/oh-my-openagent/releases/"
    for (const answers of [
      { [release + "tags/v5.1.207"]: "{}" },
      { [release + "tags/v5.1.207"]: '{"id":"42"}' },
      { [release + "tags/v5.1.207"]: "hangs" },
      { [release + "42/assets?per_page=100"]: "fails [[]]" },
      { [release + "42/assets?per_page=100"]: "[]" },
      { [release + "42/assets?per_page=100"]: "[{}]" },
      { [release + "42/assets?per_page=100"]: '[[{"name":"a","id":1},{"name":"a","id":2}]]' },
      { [release + "42/assets?per_page=100"]: '[[{"name":"a"}]]' },
      { [release + "42/assets?per_page=100"]: "<html>" },
    ]) {
      const run = upload({ assets: [], answers })
      expect(run.status, JSON.stringify(answers)).toBe(1)
      expect(run.uploads).toEqual([])
    }
  })

  test("a file that gh only says it uploaded is uploaded again", () => {
    const run = upload({ assets: [], lost: true })
    expect(run.status, run.stderr).toBe(0)
    expect(bytesOf(run.assets)).toEqual(files)
  })

  test("an upload that hangs is ended, and what it left out is uploaded again", () => {
    const run = upload({ assets: [], hanging: 1 })
    expect(run.status, run.stderr).toBe(0)
    expect(run.uploads).toHaveLength(2)
    expect(bytesOf(run.assets)).toEqual(files)
  })

  test("an upload that never succeeds ends", () => {
    const run = upload({ assets: [], broken: 99 }, { ...files, a: "1", b: "2", c: "3" })
    expect(run.status).toBe(1)
    expect(run.uploads).toHaveLength(3)
    expect(run.stderr).toContain("Still missing")
  })
})

test("publish.yml writes release files only through the script", () => {
  const workflow = readFileSync(new URL("../.github/workflows/publish.yml", import.meta.url), "utf8")
  const step = runBlock(workflow, "      - name: Upload release assets\n", "      - name: Verify uploaded assets\n")
  expect(step).toContain('node .github/scripts/upload-release-files.mjs "v${VERSION}" .omo/release-binaries/omo-*')
  expect(workflow).not.toMatch(/gh release upload|--clobber/)
})
