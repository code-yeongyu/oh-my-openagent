import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { isAbsolute, join, resolve, sep } from "node:path"
import { fileURLToPath } from "node:url"
import { afterAll, describe, expect, test } from "bun:test"

type JsonObject = Record<string, unknown>

const packageRoot = new URL("../", import.meta.url)
const repoRoot = new URL("../../../", import.meta.url)
const packageDir = fileURLToPath(packageRoot)
const tsgo = fileURLToPath(new URL("node_modules/@typescript/native-preview/bin/tsgo", repoRoot))
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "omo-hermetic-types-")))

afterAll(() => rmSync(scratch, { recursive: true, force: true }))

async function readJsonObject(url: URL): Promise<JsonObject> {
  const parsed: unknown = JSON.parse(await readFile(url, "utf8"))
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
    throw new Error(`${url.pathname} must contain a JSON object`)
  return parsed as JsonObject
}

function stringRecord(record: JsonObject, key: string): Record<string, string> {
  const value = record[key]
  if (typeof value !== "object" || value === null) throw new Error(`${key} must be an object`)
  return value as Record<string, string>
}

function isInsidePackageNodeModules(typeRoot: string): boolean {
  const target = resolve(packageDir, typeRoot)
  const nodeModules = resolve(packageDir, "node_modules")
  return target === nodeModules || target.startsWith(`${nodeModules}${sep}`)
}

const toPosix = (path: string): string => path.replaceAll("\\", "/")

type DecoyListing = {
  decoy: string
  exitCode: number
  stdout: string
  stderr: string
  files: string[]
  nodeTypes: string[]
}

// A project beside a decoy @types/node in a parent folder. The decoy declares DECOY_ONLY, which the project's source
// reads: a checker that resolves the decoy accepts that name, a hermetic one reports it missing.
async function decoyProject(
  name: string,
  linkPackageNodeTypes: boolean,
  source: string,
): Promise<{ decoy: string; project: string }> {
  const decoy = join(scratch, name)
  const project = join(decoy, "project")
  mkdirSync(join(decoy, "node_modules", "@types", "node"), { recursive: true })
  writeFileSync(
    join(decoy, "node_modules", "@types", "node", "package.json"),
    JSON.stringify({ name: "@types/node", version: "0.0.0-decoy", types: "index.d.ts" }),
  )
  writeFileSync(
    join(decoy, "node_modules", "@types", "node", "index.d.ts"),
    'declare module "child_process" { interface ForkOptions { cwd?: string } }\ndeclare var DECOY_ONLY: number\n',
  )
  mkdirSync(join(project, "src"), { recursive: true })
  mkdirSync(join(project, "node_modules", "@types"), { recursive: true })
  writeFileSync(join(project, "src", "index.ts"), source)
  symlinkSync(
    realpathSync(join(packageDir, "node_modules", "bun-types")),
    join(project, "node_modules", "bun-types"),
    "junction",
  )
  if (linkPackageNodeTypes)
    symlinkSync(
      realpathSync(join(packageDir, "node_modules", "@types", "node")),
      join(project, "node_modules", "@types", "node"),
      "junction",
    )
  const tsconfig = await readJsonObject(new URL("tsconfig.json", packageRoot))
  writeFileSync(
    join(project, "tsconfig.json"),
    JSON.stringify({ compilerOptions: tsconfig.compilerOptions, include: ["src/**/*"] }),
  )
  return { decoy, project }
}

async function listNodeTypesUnderDecoyParent(name: string, linkPackageNodeTypes: boolean): Promise<DecoyListing> {
  const { decoy, project } = await decoyProject(name, linkPackageNodeTypes, "export const probe = 1\n")
  const proc = Bun.spawn([process.execPath, tsgo, "-p", join(project, "tsconfig.json"), "--listFilesOnly"], {
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  const files = stdout
    .split(/\r?\n/)
    .filter((line) => isAbsolute(line))
    .map(toPosix)
  return {
    decoy: toPosix(join(decoy, "node_modules")),
    exitCode,
    stdout,
    stderr,
    files,
    nodeTypes: files.filter((file) => file.includes("/@types/node/")),
  }
}

// The root gate type checks with `bun check` (#11771), so the same parent-folder decoy is run through it too (#11782).
async function bunCheckUnderDecoyParent(
  name: string,
  linkPackageNodeTypes: boolean,
): Promise<{ exitCode: number; errors: string[] }> {
  const { project } = await decoyProject(name, linkPackageNodeTypes, "export const probe: number = DECOY_ONLY\n")
  const proc = Bun.spawn(
    [process.execPath, "check", "--no-script", "--all", "--no-pretty", "-p", join(project, "tsconfig.json")],
    { stdout: "pipe", stderr: "pipe" },
  )
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  const errors = `${stdout}\n${stderr}`.split(/\r?\n/).filter((line) => /error TS\d+:/.test(line))
  return { exitCode, errors }
}

// A frozen install may leave the root's overridden @types/node out of node_modules, and tsc/tsgo then walks up to a
// parent folder's @types (a different version), so the same commit typechecked differently by checkout location (#10320).
describe("omo-senpi typecheck resolves only its own type packages", () => {
  test("#given the package manifest #when its type packages are read #then @types/node and bun-types are declared at the root's pinned versions", async () => {
    const pkg = await readJsonObject(new URL("package.json", packageRoot))
    const root = await readJsonObject(new URL("package.json", repoRoot))
    const dev = stringRecord(pkg, "devDependencies")

    expect(dev["@types/node"]).toBe(stringRecord(root, "overrides")["@types/node"])
    expect(dev["bun-types"]).toBe(stringRecord(root, "devDependencies")["bun-types"])
  })

  test("#given a decoy @types/node in a parent folder and the package's own install #when the program is listed #then @types/node comes only from the package's install", async () => {
    const { decoy, exitCode, stderr, nodeTypes } = await listNodeTypesUnderDecoyParent("installed", true)

    expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" })
    expect(nodeTypes.length).toBeGreaterThan(0)
    expect(nodeTypes.filter((file) => file.startsWith(decoy))).toEqual([])
  }, 60_000)

  test("#given a decoy @types/node in a parent folder and no local @types/node #when the program is listed #then tsgo reports node types as missing and never loads the decoy", async () => {
    const { decoy, exitCode, stdout, stderr, files, nodeTypes } = await listNodeTypesUnderDecoyParent(
      "missing-install",
      false,
    )

    expect({ exitCode, stderr }).toEqual({ exitCode: 1, stderr: "" })
    expect(stdout.split(/\r?\n/).some((line) => line.includes("error TS2688:") && line.includes("'node'"))).toBe(true)
    expect(files.some((file) => file.includes("/bun-types/"))).toBe(true)
    expect(nodeTypes.filter((file) => file.startsWith(decoy))).toEqual([])
  }, 60_000)

  test("#given a decoy @types/node in a parent folder and the package's own install #when bun check runs #then the decoy's global is unknown", async () => {
    const { exitCode, errors } = await bunCheckUnderDecoyParent("bun-check-installed", true)

    expect(exitCode).toBe(1)
    expect(errors).toHaveLength(1)
    expect(errors[0]).toContain("TS2304")
    expect(errors[0]).toContain("'DECOY_ONLY'")
  })

  test("#given a decoy @types/node in a parent folder and no local @types/node #when bun check runs #then node types are reported missing instead of read from the decoy", async () => {
    const { exitCode, errors } = await bunCheckUnderDecoyParent("bun-check-missing-install", false)

    expect(exitCode).toBe(1)
    expect(errors.some((line) => line.includes("TS2688") && line.includes("'node'"))).toBe(true)
  })

  test.each([
    ["./node_modules/@types", true],
    ["./node_modules", true],
    ["./node_modules/../..", false],
    ["../../node_modules/@types", false],
  ])(
    "#given the type root %s #when it is resolved against the package #then package-local is %p",
    (typeRoot, expected) => {
      expect(isInsidePackageNodeModules(typeRoot)).toBe(expected)
    },
  )

  test("#given the tsconfig #when its type roots are resolved #then every root is inside the package's own node_modules", async () => {
    const tsconfig = await readJsonObject(new URL("tsconfig.json", packageRoot))
    const options = tsconfig.compilerOptions as JsonObject
    const typeRoots = options.typeRoots as unknown

    expect(Array.isArray(typeRoots) && typeRoots.length > 0).toBe(true)
    expect((typeRoots as string[]).filter((root) => !isInsidePackageNodeModules(root))).toEqual([])
    expect(options.types).toEqual(["bun-types", "node"])
  })
})
