import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, join } from "node:path"
import { pathToFileURL } from "node:url"
import { expect, test } from "bun:test"

test("#given Senpi exports rpc-entry for import only #when Node builds a fallback spawn #then it uses the entry the package manifest declares", async () => {
  const sourceDir = dirname(import.meta.path)
  const bundleDir = mkdtempSync(join(sourceDir, ".spawn-node-runtime-"))

  try {
    const build = await Bun.build({
      entrypoints: [join(sourceDir, "spawn.ts")],
      outdir: bundleDir,
      target: "node",
      format: "esm",
    })
    expect(build.success).toBe(true)

    const output = build.outputs[0]
    if (output === undefined) throw new TypeError("spawn bundle output is missing")

    const script = `
      import { buildRpcSpawn } from ${JSON.stringify(pathToFileURL(output.path).href)}
      const descriptor = buildRpcSpawn(
        {
          task_id: "st_node_runtime",
          cwd: process.cwd(),
          state_dir: "/tmp/st_node_runtime",
          prompt: "READY",
        },
        {
          isBunBinary: false,
          execPath: process.execPath,
          platform: process.platform,
          parentEnv: { PATH: "" },
          resolveSenpiExecutable: () => null,
        },
      )
      console.log(descriptor.args[0])
    `
    const child = spawnSync("node", ["--input-type=module", "--eval", script], {
      cwd: sourceDir,
      encoding: "utf8",
    })

    expect(`${child.status}\n${child.stderr}`).toBe("0\n")
    const senpiRoot = dirname(createRequire(import.meta.url).resolve("@code-yeongyu/senpi/package.json"))
    const declared = (
      JSON.parse(readFileSync(join(senpiRoot, "package.json"), "utf8")) as {
        exports: Record<string, { import: string }>
      }
    ).exports["./rpc-entry"]?.import
    expect(declared).toBeDefined()
    expect(child.stdout.trim()).toEndWith(join("@code-yeongyu", "senpi", declared ?? ""))
  } finally {
    rmSync(bundleDir, { recursive: true, force: true })
  }
})
