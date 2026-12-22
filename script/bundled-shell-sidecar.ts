// script/bundled-shell-sidecar.ts
// The bash shell a Windows release binary carries (#17368), taken from the package the pinned senpi depends on and
// checked against release-binary-shell-fixture.json. Until senpi names those packages no target carries a shell.

import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { zstdDecompressSync } from "node:zlib"
import { z } from "zod"
import { readSenpiPackageJson } from "./engine-build-defines"
import { resolvePackageDir, senpiPackageDir, type SidecarSource } from "./engine-sidecar-sources"

const FIXTURE_NAME = "release-binary-shell-fixture.json"
const PACKAGE_PREFIX = "@code-yeongyu/senpi-shell-"
const PAYLOAD_ROOT = "native/shell/"
/** bash.exe alone outweighs the headroom under MAX_BINARY_BYTES, so it is embedded compressed. */
const COMPRESSED_FILE = "bash.exe"
const COMPRESSED_SUFFIX = ".zst"
const ZSTD_LEVEL = 19

const EXECUTABLES = ["bash.exe", "sh.exe", "tools/timeout.exe"] as const
const DOCUMENTS = ["manifest.json", "LICENSE", "THIRD-PARTY-NOTICES.txt"] as const

const digestSchema = z.object({ sha256: z.string().regex(/^[0-9a-f]{64}$/), size: z.number().int().positive() })
const filesSchema = z.object({ "bash.exe": digestSchema, "sh.exe": digestSchema, "tools/timeout.exe": digestSchema })
const x64Schema = z.object({ host: z.literal("win32-x64"), files: filesSchema })
const fixtureSchema = z.object({
  version: z.string().min(1),
  targets: z.object({
    "windows-x64": x64Schema,
    "windows-x64-baseline": x64Schema,
    "windows-arm64": z.object({ host: z.literal("win32-arm64"), files: filesSchema }),
  }),
})
const senpiSchema = z.object({ optionalDependencies: z.record(z.string(), z.string()).optional() })

export interface BundledShellInputs {
  /** The installed senpi's parsed package.json. */
  readonly senpiManifest: unknown
  /** The parsed fixture; undefined while the repository has none. */
  readonly fixture: unknown
  readonly resolvePackageDir: (packageName: string) => string | undefined
  readonly runCommand: (command: string, args: readonly string[], cwd: string) => void
}

function runCommand(command: string, args: readonly string[], cwd: string): void {
  const result = spawnSync(command, [...args], { cwd, stdio: "inherit" })
  if (result.error !== undefined) throw result.error
  if (result.status !== 0) throw new Error(`${command} ${args.join(" ")} failed with exit code ${result.status ?? 1}`)
}

function installedBundledShellInputs(): BundledShellInputs {
  const fixturePath = join(import.meta.dir, FIXTURE_NAME)
  return {
    senpiManifest: readSenpiPackageJson(senpiPackageDir),
    fixture: existsSync(fixturePath) ? JSON.parse(readFileSync(fixturePath, "utf8")) : undefined,
    resolvePackageDir,
    runCommand,
  }
}

function promisedShell(target: string, inputs: BundledShellInputs) {
  if (target !== "windows-x64" && target !== "windows-x64-baseline" && target !== "windows-arm64") return undefined
  const dependencies = senpiSchema.parse(inputs.senpiManifest).optionalDependencies ?? {}
  if (!Object.keys(dependencies).some((name) => name.startsWith(PACKAGE_PREFIX))) return undefined
  if (inputs.fixture === undefined) {
    throw new Error(`script/${FIXTURE_NAME} is missing, but the pinned senpi depends on the bundled shell packages`)
  }
  const fixture = fixtureSchema.parse(inputs.fixture)
  const { host, files } = fixture.targets[target]
  const packageName = `${PACKAGE_PREFIX}${host}`
  const pinned = dependencies[packageName]
  if (pinned !== fixture.version) {
    throw new Error(
      `${FIXTURE_NAME} names ${packageName}@${fixture.version}, but the pinned senpi depends on ${pinned ?? "no version of it"}`,
    )
  }
  return { packageSpec: `${packageName}@${fixture.version}`, packageName, payload: `${PAYLOAD_ROOT}${host}`, files }
}

function packPackage(packageSpec: string, packRoot: string, inputs: BundledShellInputs): string {
  mkdirSync(packRoot, { recursive: true })
  inputs.runCommand("npm", ["pack", packageSpec], packRoot)
  const tarball = readdirSync(packRoot).find((name) => name.endsWith(".tgz"))
  if (tarball === undefined) throw new Error(`npm pack produced no tarball for ${packageSpec}`)
  inputs.runCommand("tar", ["xzf", tarball], packRoot)
  return join(packRoot, "package")
}

/**
 * The verified shell files for a release target, mapped to where the runtime unpacks them. A package that is not
 * installed (every non-Windows build host) is packed into `packRoot`, which must outlive the returned sources.
 */
export function bundledShellSidecarSources(
  target: string,
  packRoot: string,
  inputs: BundledShellInputs = installedBundledShellInputs(),
): readonly SidecarSource[] {
  const shell = promisedShell(target, inputs)
  if (shell === undefined) return []
  const packageDir = inputs.resolvePackageDir(shell.packageName) ?? packPackage(shell.packageSpec, packRoot, inputs)
  for (const name of EXECUTABLES) {
    const expected = shell.files[name]
    const actual = digestOf(readFileSync(join(packageDir, name)))
    if (actual.sha256 !== expected.sha256 || actual.size !== expected.size) {
      throw new Error(
        `${shell.packageSpec} ${name} is ${actual.sha256} (${actual.size} bytes), but ${FIXTURE_NAME} names ${expected.sha256} (${expected.size} bytes)`,
      )
    }
  }
  return [...EXECUTABLES, ...DOCUMENTS].map((name) => ({
    from: join(packageDir, name),
    to: `${shell.payload}/${name}`,
    required: true,
  }))
}

function embeddedShellPath(relPath: string): string {
  return relPath.endsWith(`/${COMPRESSED_FILE}`) ? `${relPath}${COMPRESSED_SUFFIX}` : relPath
}

/** The payload paths a target's binary must embed, known from the fixture without obtaining the package. */
export function bundledShellRelPaths(
  target: string,
  inputs: BundledShellInputs = installedBundledShellInputs(),
): readonly string[] {
  const shell = promisedShell(target, inputs)
  if (shell === undefined) return []
  return [...EXECUTABLES, ...DOCUMENTS].map((name) => embeddedShellPath(`${shell.payload}/${name}`))
}

export function stageBundledShell(
  target: string,
  stageDir: string,
  inputs: BundledShellInputs = installedBundledShellInputs(),
): readonly string[] {
  const packRoot = mkdtempSync(join(tmpdir(), "omo-shell-pack-"))
  try {
    return bundledShellSidecarSources(target, packRoot, inputs).map((source) => {
      const relPath = embeddedShellPath(source.to)
      const destination = join(stageDir, relPath)
      const bytes = readFileSync(source.from)
      mkdirSync(dirname(destination), { recursive: true })
      writeFileSync(destination, relPath === source.to ? bytes : Bun.zstdCompressSync(bytes, { level: ZSTD_LEVEL }))
      chmodSync(destination, source.to.endsWith(".exe") ? 0o755 : 0o644)
      return relPath
    })
  } finally {
    rmSync(packRoot, { recursive: true, force: true })
  }
}

function digestOf(bytes: Uint8Array): { readonly sha256: string; readonly size: number } {
  return { sha256: createHash("sha256").update(bytes).digest("hex"), size: bytes.byteLength }
}

/** How the manifest describes a compressed shell asset: the unpacked file, and the stored bytes beside it. */
export function compressedShellEntry(relPath: string, stored: Uint8Array) {
  if (!relPath.startsWith(PAYLOAD_ROOT) || !relPath.endsWith(COMPRESSED_SUFFIX)) return undefined
  return {
    relPath: relPath.slice(0, -COMPRESSED_SUFFIX.length),
    ...digestOf(zstdDecompressSync(stored)),
    stored: { relPath, ...digestOf(stored), encoding: "zstd" as const },
  }
}
