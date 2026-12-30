// The signing checkout has Bun and the lockfile, with no installed dependencies.
import { createHash } from "node:crypto"
import { constants, copyFileSync, lstatSync, readFileSync, unlinkSync } from "node:fs"
import { join } from "node:path"
import { inspectSignatures, TEAM_ID } from "../workflows/operator-darwin-verify.ts"

const packages = [
  { name: "senpi", alias: "@code-yeongyu/senpi", kind: "senpi-grep" },
  { name: "senpi-pty", alias: "@earendil-works/pi-pty", kind: "senpi-pty" },
  { name: "senpi-tui", alias: "@earendil-works/pi-tui", kind: "darwin-platform" },
] as const

const hosts = ["darwin-arm64", "darwin-x64"] as const
const addons = packages.flatMap(({ name, kind }) =>
  hosts.map((host) => ({
    name,
    host,
    identifier: `ai.sisyphuslabs.omo.${kind}`,
    path:
      kind === "darwin-platform"
        ? `native/darwin/prebuilds/${host}/darwin-platform.node`
        : `native/prebuilds/${host}/${kind.replace("-", "_")}.${host}.node`,
  })),
)

function requireInventory(actual: string[], expected: string[]) {
  const missing = expected.filter((path) => !actual.includes(path))
  const extra = actual.filter((path) => !expected.includes(path))
  if (missing.length || extra.length) throw new Error(`Darwin addons: missing [${missing}], extra [${extra}]`)
}

const darwinNode = (path: string) => path.endsWith(".node") && path.includes("darwin")

export async function fetchAddons(
  lock: string,
  destination: string,
  request: (url: string, init: RequestInit) => Promise<Response> = fetch,
) {
  const { packages: entries } = Bun.JSONC.parse(lock) as { packages: Record<string, unknown[]> }
  for (const { name, alias } of packages) {
    const [spec, , , integrity] = entries[alias] ?? []
    const prefix = `@code-yeongyu/${name}@`
    if (typeof spec !== "string" || !spec.startsWith(prefix)) throw new Error(`Missing lock entry for ${name}`)
    const version = spec.slice(prefix.length)
    if (!/^\d+\.\d+\.\d+(-[\w.-]+)?$/.test(version)) throw new Error(`Invalid version for ${name}`)
    const response = await request(`https://registry.npmjs.org/@code-yeongyu/${name}/-/${name}-${version}.tgz`, {
      redirect: "error",
    })
    if (!response.ok) throw new Error(`${spec}: HTTP ${response.status}`)
    const bytes = await response.bytes()
    if (`sha512-${createHash("sha512").update(bytes).digest("base64")}` !== integrity)
      throw new Error(`${spec}: bun.lock integrity mismatch`)

    // Read only regular files. Archive names never become destination paths.
    const files = await new Bun.Archive(bytes).files("**/*.node")
    const expected = addons.filter((addon) => addon.name === name)
    requireInventory(
      [...files.keys()].filter(darwinNode),
      expected.map(({ path }) => `package/${path}`),
    )
    for (const { path } of expected) {
      const file = files.get(`package/${path}`)
      if (!file) throw new Error(`Missing ${path}`)
      await Bun.write(join(destination, path), file)
    }
  }
}

function filesIn(root: string) {
  return [...new Bun.Glob("**/*").scanSync({ cwd: root, dot: true, onlyFiles: true })].map((path) =>
    path.replaceAll("\\", "/"),
  )
}

export function replaceAddon(source: string, installed: string) {
  // Bun links installed files into its store. Never open the original inode for writing.
  unlinkSync(installed)
  copyFileSync(source, installed, constants.COPYFILE_EXCL)
}

export function stageAddons(root: string, installed: Record<string, string>) {
  requireInventory(
    filesIn(root),
    addons.map(({ path }) => path),
  )
  for (const { name } of packages) {
    requireInventory(
      filesIn(installed[name]).filter(darwinNode),
      addons.filter((a) => a.name === name).map((a) => a.path),
    )
  }
  for (const { name, host, path, identifier } of addons) {
    const source = join(root, path)
    const target = join(installed[name], path)
    if (!lstatSync(source).isFile() || !lstatSync(target).isFile()) throw new Error(`Expected regular file: ${path}`)
    const slices = inspectSignatures(readFileSync(source))
    const cpu = host === "darwin-arm64" ? 0x0100000c : 0x01000007
    const [slice] = slices
    if (
      slices.length !== 1 ||
      slice.cpuType !== cpu ||
      slice.identifier !== identifier ||
      slice.team !== TEAM_ID ||
      slice.signerTeam !== TEAM_ID ||
      !slice.runtime
    )
      throw new Error(`Invalid signed addon: ${path}`)
    replaceAddon(source, target)
  }
}

// The TUI ships its entire Darwin directory. Grep and pty follow the per-target release fixture.
export function verifyStagedAddons(
  root: string,
  entries: readonly { relPath: string; sha256: string }[],
  prebuilds: readonly string[],
) {
  const expected = [...prebuilds, ...addons.filter((addon) => addon.name === "senpi-tui").map((addon) => addon.path)]
  const staged = entries.filter(({ relPath }) => darwinNode(relPath))
  requireInventory(
    staged.map(({ relPath }) => relPath),
    expected,
  )
  for (const { relPath, sha256 } of staged) {
    if (
      createHash("sha256")
        .update(readFileSync(join(root, relPath)))
        .digest("hex") !== sha256
    )
      throw new Error(`Staged addon differs from signed file: ${relPath}`)
  }
}

if (import.meta.main) {
  const root = process.argv[2]
  if (!root) throw new Error("Expected an addon directory")
  await fetchAddons(readFileSync("bun.lock", "utf8"), root)
}
