import { expect, test } from "bun:test"

// The account home lookup is a native `userInfo()` call that every importer of the config core
// would otherwise pay at module evaluation; it must run only when a caller resolves config paths.
test("#given a cold config core #when its root index loads #then the account home lookup waits for the first path resolution", async () => {
  const entry = new URL("./index.ts", import.meta.url).href
  const child = Bun.spawn(
    [
      process.execPath,
      "--eval",
      `
      import { createRequire } from "node:module"
      const os = createRequire(import.meta.url)("node:os")
      const userInfo = os.userInfo
      let calls = 0
      os.userInfo = function patchedUserInfo(...args) {
        calls += 1
        return userInfo.apply(os, args)
      }
      const core = await import(${JSON.stringify(entry)})
      const callsAfterImport = calls
      core.resolveOmoConfigPaths({ cwd: process.cwd(), env: {} })
      console.log(JSON.stringify({ callsAfterImport, callsAfterResolve: calls }))
      `,
    ],
    { cwd: import.meta.dir, stdout: "pipe", stderr: "pipe", timeout: 10000 },
  )
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" })
  expect(JSON.parse(stdout)).toEqual({ callsAfterImport: 0, callsAfterResolve: 1 })
})

test("#given a cold omo-config-core + skills-loader-core import #when neither validates nor parses YAML #then zod and js-yaml stay off the import path", async () => {
  const configEntry = new URL("./index.ts", import.meta.url).href
  const skillsEntry = new URL("../../skills-loader-core/src/index.ts", import.meta.url).href
  const probe = `
    const loaded: string[] = []
    Bun.plugin({
      name: "track-hot-imports",
      setup(build) {
        build.onLoad({ filter: /.*/ }, (args) => {
          loaded.push(args.path.replaceAll("\\\\", "/"))
          return undefined
        })
      },
    })
    const configMod = await import(${JSON.stringify(configEntry)})
    const skills = await import(${JSON.stringify(skillsEntry)})
    const zodAtImport = loaded.filter((p) => p.includes("/zod/")).length
    const yamlLoads = () => loaded.filter((p) => p.includes("/js-yaml/")).length
    const yamlAtImport = yamlLoads()
    skills.parseSkillMcpConfigFromFrontmatter("---\\nname: x\\nmcp: {}\\n---\\n")
    const yamlAfterParse = yamlLoads()
    const parsed = configMod.OmoConfigSchema.safeParse({})
    const zodAfterParse = loaded.filter((p) => p.includes("/zod/")).length
    console.log(JSON.stringify({ zodAtImport, yamlAtImport, yamlAfterParse, parseOk: parsed.success, zodAfterParse }))
  `
  const child = Bun.spawn([process.execPath, "-e", probe], {
    cwd: import.meta.dir,
    stdout: "pipe",
    stderr: "pipe",
  })
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" })
  const data = JSON.parse(stdout.trim())
  expect(data.zodAtImport).toBe(0)
  expect(data.yamlAtImport).toBe(0)
  expect(data.yamlAfterParse).toBeGreaterThan(0)
  expect(data.parseOk).toBe(true)
  expect(data.zodAfterParse).toBeGreaterThan(0)
})
