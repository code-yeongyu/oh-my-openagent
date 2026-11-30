import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

// Package contract (#15641): a plain node script and a plain bun script import the omo-ai/sdk
// bundle this package ships. Its sync reads run, and the person-only calls refuse without an admitted terminal, the way
// the CLI's sync verbs do, because both call the one terminal-check core.
const pkgRoot = join(import.meta.dir, "..")
const PROBE = `import { createOmoSdk } from "omo-ai/sdk"
const sdk = createOmoSdk({ env: {} })
const answers = {
  status: await sdk.sync.status(),
  list: await sdk.sync.ownership.list(),
  use: await sdk.sync.ownership.use({ files: 0 }),
  enable: await sdk.sync.enable({ onCode: () => {}, confirm: () => true }),
  recover: await sdk.sync.recover({ confirm: () => true }),
}
sdk.close()
console.log(JSON.stringify(answers))
`

let dir = ""

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "omo-sdk-script-"))
  const pkg = join(dir, "node_modules/omo-ai")
  mkdirSync(join(pkg, "bin/lib"), { recursive: true })
  mkdirSync(join(dir, "home"))
  for (const file of ["omo-sdk.generated.js", "omo-sdk.generated.d.ts"])
    cpSync(join(pkgRoot, "bin/lib", file), join(pkg, "bin/lib", file))
  cpSync(join(pkgRoot, "package.json"), join(pkg, "package.json"))
  writeFileSync(join(dir, "package.json"), JSON.stringify({ type: "module" }))
  writeFileSync(join(dir, "probe.mjs"), PROBE)
})

afterAll(() => rmSync(dir, { recursive: true, force: true }))

async function runScript(runtime: string): Promise<Record<string, unknown>> {
  const child = Bun.spawn([runtime, "probe.mjs"], {
    cwd: dir,
    env: { PATH: process.env["PATH"] ?? "", HOME: join(dir, "home"), USERPROFILE: join(dir, "home") },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  expect({ code, stderr }).toEqual({ code: 0, stderr: "" })
  return JSON.parse(stdout)
}

const refusedAtTerminal = {
  kind: "error",
  error: { code: "sender_not_allowed", details: { reason: "no_controlling_terminal" } },
}

describe("omo-ai/sdk from a plain script", () => {
  test.each([
    ["node", "node"],
    ["bun", process.execPath],
  ])(
    "#given a %s script and no terminal #when it calls the sync namespace #then the reads run and use, enable and recover refuse",
    async (_name, runtime) => {
      const answers = await runScript(runtime)
      expect(answers["status"]).toMatchObject({ kind: "error", error: { code: "signed_out" } })
      expect(answers["list"]).toMatchObject({ kind: "error", error: { code: "signed_out" } })
      expect(answers["use"]).toMatchObject(refusedAtTerminal)
      expect(answers["enable"]).toMatchObject(refusedAtTerminal)
      expect(answers["recover"]).toMatchObject(refusedAtTerminal)
    },
  )
})
