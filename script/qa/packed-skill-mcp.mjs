// After bun run build, run node script/qa/packed-skill-mcp.mjs.
import { execFileSync, spawnSync } from "node:child_process"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

async function probe() {
  const { default: assert } = await import("node:assert/strict")
  const { omoPlugin } = await import("oh-my-opencode")
  const directory = process.cwd()
  const hooks = await omoPlugin({ directory, worktree: directory, client: {}, project: { id: "test" } })
  try {
    const config = {}
    await hooks.config(config)
    const agents = Object.keys(config.agent)
    assert(agents.some((name) => /sisyphus/i.test(name)))
    const result = await hooks.tool.skill.execute({ name: "x" }, { sessionID: "test", directory })
    assert.match(result, /packed-probe/)
    console.log("PASS packed MCP, agent keys", agents.length)
  } finally {
    await hooks.dispose()
  }
}

const root = mkdtempSync(join(tmpdir(), "packed-skill-"))
try {
  const archive = execFileSync("npm", ["pack", "--silent", "--ignore-scripts", "--pack-destination", root], {
    encoding: "utf8",
  }).trim()
  writeFileSync(join(root, "package.json"), '{"private":true}')
  execFileSync(
    "npm",
    ["install", "--ignore-scripts", "--omit=optional", "--no-audit", "--no-fund", join(root, archive)],
    {
      cwd: root,
      stdio: "inherit",
    },
  )
  // Resolve from the installed tarball, outside the workspace dependency tree.
  writeFileSync(join(root, "probe.mjs"), `(${probe})().catch(error => { console.error(error); process.exitCode = 1 })`)
  for (const runtime of ["bun", "node"]) {
    const cwd = join(root, runtime, "project")
    const home = join(root, runtime, "home")
    const skill = join(cwd, ".opencode", "skills", "x")
    mkdirSync(skill, { recursive: true })
    writeFileSync(
      join(skill, "SKILL.md"),
      "---\nname: x\ndescription: uses an mcp server\nmcp:\n  packed-probe: {}\n---\nhi\n",
    )
    const args = runtime === "bun" ? ["--no-install", "../../probe.mjs"] : ["../../probe.mjs"]
    console.log(runtime, ...args)
    const child = spawnSync(runtime, args, {
      cwd,
      stdio: "inherit",
      timeout: 30000,
      env: {
        ...process.env,
        HOME: home,
        OMO_HOME: join(home, ".omo"),
        XDG_CONFIG_HOME: join(home, "config"),
        XDG_DATA_HOME: join(home, "data"),
        XDG_STATE_HOME: join(home, "state"),
        XDG_CACHE_HOME: join(home, "cache"),
        NODE_PATH: "",
        DO_NOT_TRACK: "1",
      },
    })
    if (child.error) throw child.error
    if (child.status !== 0) process.exitCode = 1
  }
} finally {
  rmSync(root, { recursive: true, force: true })
}
