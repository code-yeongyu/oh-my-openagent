import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { removeTree } from "../../../test-support/remove-tree"
import { SIDECAR_RECEIPT_NAME } from "../install-receipt"

// Install contract (docs/reference/omo-install-contract.md): a start of the installed launcher, `--version`
// included, leaves every receipt that names it stating the build that runs there. An installer's and an updater's
// closing `<launcher> --version` is such a start, which is how the receipt is true before either returns, even
// when the updater is a release from before the contract. Only a real executable compiled from compile-entry.ts
// runs that start; the embedded runtime is the smallest one it accepts.
const exe = process.platform === "win32" ? ".exe" : ""
const root = mkdtempSync(join(tmpdir(), "omo-compiled-receipt-"))
// The build is written where an installer or an updater leaves the launcher: this home's install directory.
const home = join(root, "home")
const launcher = join(home, ".local", "bin", `omo${exe}`)
const sidecar = join(dirname(launcher), SIDECAR_RECEIPT_NAME)
const homeReceipt = join(home, ".omo", "install.json")
// A prerelease as omo-ai publishes it; its GitHub release, and so its receipt, spells it 9.9.9-beta.7.
const version = "9.9.9-0.beta.7"

function write(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content)
}

/** A receipt as an installer from before the contract wrote it, for an older release at `binPath`. */
const olderReceipt = (binPath: string): string =>
  `${JSON.stringify(
    {
      method: "standalone",
      channel: "latest",
      version: "9.9.8",
      asset: "omo-older-asset",
      binPath,
      profileEdits: [],
      installedAt: "2026-11-27T18:20:04Z",
    },
    null,
    2,
  )}\n`

async function askVersion() {
  const child = Bun.spawn([launcher, "--version"], {
    cwd: home,
    env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home, DO_NOT_TRACK: "1" },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  return { stdout, stderr, code }
}

beforeAll(async () => {
  // The embedded payload root is named exactly as the release build names it (EMBEDDED_PAYLOAD_ROOT).
  const stage = join(root, "stage", "omo-runtime")
  const packageJson = `${JSON.stringify({ name: "omo-ai", version })}\n`
  write(join(stage, "package.json"), packageJson)
  const manifest = {
    omoAiVersion: version,
    enginePin: "fixture",
    manifestSha: "fixture",
    entries: [
      {
        relPath: "package.json",
        sha256: createHash("sha256").update(packageJson).digest("hex"),
        mode: 0o600,
        size: Buffer.byteLength(packageJson),
      },
    ],
  }
  write(join(stage, "runtime-manifest.json"), `${JSON.stringify(manifest)}\n`)
  const entry = join(import.meta.dir, "..", "compile-entry.ts")
  const build = Bun.spawn([process.execPath, "build", "--compile", `--asset=${stage}`, entry, "--outfile", launcher], {
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(build.stdout).text(),
    new Response(build.stderr).text(),
    build.exited,
  ])
  if (code !== 0) throw new Error(`bun build --compile failed:\n${stdout}\n${stderr}`)
}, 300_000)

afterAll(() => removeTree(root))

describe("compiled omo launcher and its install receipt", () => {
  test("#given this build installed over an older release, its own receipt still stating the older one and the home receipt naming another install #when it is asked for --version as installers and updaters ask #then it answers, its receipt states this build and the other install's is left byte for byte", async () => {
    // given
    write(sidecar, olderReceipt(launcher))
    const other = olderReceipt(join(home, "apps", "another", `omo${exe}`))
    write(homeReceipt, other)

    // when
    const result = await askVersion()

    // then
    expect(result.stderr).toBe("")
    expect(result.code).toBe(0)
    expect(result.stdout).toContain(`omo ${version} (engine: `)
    expect(JSON.parse(readFileSync(sidecar, "utf8"))).toMatchObject({
      schema: 1,
      method: "standalone",
      channel: "beta",
      version: "9.9.9-beta.7",
      binPath: launcher,
    })
    expect(readFileSync(homeReceipt, "utf8")).toBe(other)
  })
})
