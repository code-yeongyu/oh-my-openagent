import { afterAll, beforeAll, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { removeTree } from "../test-support/remove-tree"
import { stageEngineSidecars } from "./build-omo-binary"

// omo#17921: a start loads codemode as one bundled file, and its kernels still start from the source tree beside it.

const repoRoot = resolve(import.meta.dir, "..")
const driver = fileURLToPath(import.meta.resolve("./codemode-entry-bundle.fixture.ts"))
let root: string
let packageDir: string

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "omo-codemode-entry-")))
  const stageDir = join(root, "stage")
  mkdirSync(stageDir)
  stageEngineSidecars(stageDir, new Set())
  packageDir = join(stageDir, "node_modules", "@code-yeongyu", "senpi-codemode")
})

afterAll(() => removeTree(root))

test("#given the staged payload #when codemode is read #then the package points at the one bundled entry", () => {
  const manifest = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8"))
  expect(manifest.pi.extensions).toEqual(["./dist/index.js"])
  expect(existsSync(join(packageDir, "dist", "index.js"))).toBe(true)
})

test("#given the bundled entry #when its file locations are resolved #then each one names a file of the source tree", () => {
  const bundle = readFileSync(join(packageDir, "dist", "index.js"), "utf8")
  const located = [...bundle.matchAll(/new URL\(\s*(["'`])([^"'`]+)\1\s*,\s*import\.meta\.url\s*\)/g)].map(
    (match) => match[2] ?? "",
  )
  expect(located.length).toBeGreaterThan(0)
  const missing = [...new Set(located)].filter((path) => !existsSync(join(packageDir, "dist", path)))
  expect(missing).toEqual([])
  const outside = located.filter((path) =>
    relative(join(packageDir, "src"), join(packageDir, "dist", path)).startsWith(".."),
  )
  expect(outside).toEqual([])
  // A location left as it was written would resolve beside the bundle instead of beside its source.
  expect(bundle.match(/import\.meta\.(?:url|dirname|filename|dir|path)\b/g)?.length).toBe(located.length)
})

const has = (...commands: string[]): boolean => commands.some((command) => Bun.which(command) !== null)

// On a Windows runner the first start of these two outlasts the engine's 3 s version probe and this test's limit.
// The files their kernels start from are checked above on every platform.
const startsInTime = (command: string): boolean => process.platform !== "win32" && has(command)

const KERNELS = [
  { kernel: "JavaScript", available: true, request: { language: "js", code: "print('cell', 6 * 7)" } },
  { kernel: "sandbox", available: true, request: { language: "js", isolate: true, code: "print('cell', 6 * 7)" } },
  { kernel: "Python", available: has("python3", "python"), request: { language: "py", code: "print('cell', 6 * 7)" } },
  { kernel: "Ruby", available: startsInTime("ruby"), request: { language: "rb", code: 'puts "cell #{6 * 7}"' } },
  { kernel: "Julia", available: startsInTime("julia"), request: { language: "jl", code: 'println("cell ", 6 * 7)' } },
]

for (const { kernel, available, request } of KERNELS) {
  test.skipIf(!available)(
    `#given the bundled entry #when a cell runs in the ${kernel} kernel #then it answers`,
    async () => {
      const home = mkdtempSync(join(root, "home-"))
      for (const dir of ["work", "agent", "tmp", join(".senpi", "agent")])
        mkdirSync(join(home, dir), { recursive: true })
      const settings = { languages: { js: true, py: true, rb: true, jl: true }, sandbox: { enabled: true } }
      writeFileSync(join(home, ".senpi", "agent", "codemode.json"), JSON.stringify(settings))
      const temporary = join(home, "tmp")

      await using run = Bun.spawn(
        [process.execPath, driver, packageDir, home, JSON.stringify({ summary: "check the kernel", ...request })],
        {
          cwd: repoRoot,
          env: {
            PATH: process.env.PATH,
            HOME: home,
            USERPROFILE: home,
            TMPDIR: temporary,
            TEMP: temporary,
            TMP: temporary,
            SENPI_CODING_AGENT_DIR: join(home, "agent"),
            PI_OFFLINE: "1",
          },
          stdout: "pipe",
          stderr: "pipe",
        },
      )
      const [stdout, stderr, exitCode] = await Promise.all([run.stdout.text(), run.stderr.text(), run.exited])

      if (exitCode !== 0) throw new Error(`exit ${exitCode}: ${stderr.slice(-2000)}`)
      const answer = JSON.parse(stdout.trim().split("\n").at(-1) ?? "")
      // Registered while the extension loaded, before any session existed.
      expect(answer.beforeSession).toEqual([{ path: join(packageDir, "dist", "index.js"), tools: ["eval"] }])
      expect(answer.content).toEqual([{ type: "text", text: "cell 42" }])
    },
  )
}
