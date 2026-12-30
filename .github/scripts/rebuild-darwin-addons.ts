import { createHash } from "node:crypto"
import { constants, copyFileSync, lstatSync, mkdirSync, readFileSync, unlinkSync } from "node:fs"
import { dirname, join } from "node:path"
import { z } from "zod"
import { resolvePackageDir, senpiPackageDir } from "../../script/engine-sidecar-sources"

const hosts = ["darwin-arm64", "darwin-x64"]
const grep = (host: string) => `native/prebuilds/${host}/senpi_grep.${host}.node`
const pty = (host: string) => `native/prebuilds/${host}/senpi_pty.${host}.node`
const platform = (host: string) => `native/darwin/prebuilds/${host}/darwin-platform.node`

function transferAddons(mode: "collect" | "stage") {
  const packages = [
    { root: senpiPackageDir, paths: hosts.map(grep) },
    {
      root: resolvePackageDir("@code-yeongyu/senpi-pty") ?? resolvePackageDir("@earendil-works/pi-pty"),
      paths: hosts.map(pty),
    },
    { root: resolvePackageDir("@earendil-works/pi-tui"), paths: hosts.map(platform) },
  ]
  for (const { root, paths } of packages) {
    if (!root) throw new Error(`Missing package for ${paths[0]}`)
    for (const path of paths) {
      const installed = join(root, path)
      const helper = join("helpers", path)
      if (!lstatSync(installed).isFile()) throw new Error(`Expected regular file: ${installed}`)
      if (mode === "collect") {
        mkdirSync(dirname(helper), { recursive: true })
        copyFileSync(installed, helper, constants.COPYFILE_EXCL)
      } else {
        if (!lstatSync(helper).isFile()) throw new Error(`Expected regular file: ${helper}`)
        // Bun can hardlink a package into the install. Replace the directory entry, never the shared inode.
        unlinkSync(installed)
        copyFileSync(helper, installed, constants.COPYFILE_EXCL)
      }
    }
  }
}

// build-omo-binary writes one newline-terminated manifest into the compiled assets.
const manifest = z.object({
  releaseTarget: z.literal("darwin-arm64"),
  entries: z.array(z.object({ relPath: z.string(), sha256: z.string() })),
})

export function verifyEmbeddedAddons(program: Buffer, signedRoot: string) {
  const marker = '{"marker":"OMO_RUNTIME_MANIFEST_V1",'
  const start = program.indexOf(marker)
  if (start < 0 || program.indexOf(marker, start + 1) !== -1) throw new Error("Expected one runtime manifest")
  const end = program.indexOf("\n", start)
  const { entries } = manifest.parse(JSON.parse(program.toString("utf8", start, end)))

  // The builder selects grep and pty by target and copies the TUI's entire Darwin directory.
  const expected = new Set([grep("darwin-arm64"), pty("darwin-arm64"), ...hosts.map(platform)])
  for (const { relPath, sha256 } of entries) {
    if (!relPath.endsWith(".node") || !relPath.includes("darwin")) continue
    if (!expected.delete(relPath)) throw new Error(`Unexpected Darwin add-on: ${relPath}`)
    const bytes = readFileSync(join(signedRoot, relPath))
    if (createHash("sha256").update(bytes).digest("hex") !== sha256 || !program.includes(bytes))
      throw new Error(`Embedded add-on differs from signed input: ${relPath}`)
  }
  if (expected.size) throw new Error(`Missing Darwin add-ons: ${[...expected].join(", ")}`)
}

if (import.meta.main) {
  const mode = process.argv[2]
  if (mode === "collect" || mode === "stage") transferAddons(mode)
  else if (mode === "verify") verifyEmbeddedAddons(readFileSync(".omo/release-binaries/omo-darwin-arm64"), "helpers")
  else throw new Error("Expected collect, stage or verify")
}
