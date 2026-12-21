import { expect, test } from "bun:test"

// Root imports run in every process that resolves a skill, so the heavy optional subgraphs and the
// bundled SKILL.md reads must stay off the import path until a caller actually asks for them.
// A cold child imports the real root index so the module registry reflects only this import.
test(
  "#given a cold skills loader #when its root index loads #then barrels, optional modules and skill file reads stay off the import path",
  async () => {
    const entry = new URL("./index.ts", import.meta.url).href
    const child = Bun.spawn(
      [
        process.execPath,
        "--eval",
        `
      import { createRequire } from "node:module"
      const require = createRequire(import.meta.url)
      const fs = require("node:fs")
      const readFileSync = fs.readFileSync
      const reads = []
      fs.readFileSync = function patchedReadFileSync(path, ...rest) {
        reads.push(String(path))
        return readFileSync.call(this, path, ...rest)
      }
      const loader = await import(${JSON.stringify(entry)})
      const modules = Object.keys(require.cache ?? {}).map((path) => path.replaceAll("\\\\", "/"))
      const utilsBarrel = modules.filter((path) => path.endsWith("/packages/utils/src/index.ts"))
      const modelCoreBarrel = modules.filter((path) => path.endsWith("/packages/model-core/src/index.ts"))
      const picomatch = modules.filter((path) => path.includes("/picomatch/"))
      const skillReadsAtImport = reads.filter((path) => path.endsWith("SKILL.md")).length
      const frontend = loader.createBuiltinSkills().find((skill) => skill.name === "frontend")
      const frontendTemplate = frontend === undefined ? "" : frontend.template
      console.log(JSON.stringify({
        utilsBarrel,
        modelCoreBarrel,
        picomatch,
        skillReadsAtImport,
        skillReadsAfterTemplate: reads.filter((path) => path.endsWith("SKILL.md")).length,
        templateLoaded: frontendTemplate.length > 0,
      }))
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
    expect(JSON.parse(stdout)).toEqual({
      utilsBarrel: [],
      modelCoreBarrel: [],
      picomatch: [],
      skillReadsAtImport: 0,
      skillReadsAfterTemplate: 1,
      templateLoaded: true,
    })
  },
  { timeout: 15000 },
)
