import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"

import { collectCommandHooks, readAggregateHookManifests, root } from "./aggregate-plugin-fixture.mjs"

// Runs a hook's real commandWindows line through node-dispatch.cmd from plugin roots whose names carry the characters
// `cmd /c` treats specially (& ( ) @ ^) next to a space: a profile folder like `R&D x` or `John (Work)`.
const ROOT_NAMES = [
  "omo dispatch R&D x",
  "omo dispatch a (b)",
  "omo dispatch c^d @e",
  "omo dispatch x&y (z) ^w @v",
  "omo dispatch 100% !x",
  "omo dispatch plain",
]

const PROBE_CLI =
  'let input = ""\nprocess.stdin.on("data", (chunk) => { input += chunk })\nprocess.stdin.on("end", () => { console.log(JSON.stringify({ node: process.execPath, args: process.argv.slice(2), input })); process.exit(7) })\n'

async function shippedDispatchPrefix() {
  const prefixes = new Set()
  for (const manifest of await readAggregateHookManifests()) {
    for (const { handler } of collectCommandHooks(manifest.hooks, manifest.source)) {
      const line = handler.commandWindows
      if (typeof line !== "string" || !line.includes("node-dispatch.cmd")) continue
      // Everything up to the plugin-relative target: the dispatcher path, its closing quote and the space after it.
      const end = line.indexOf("node-dispatch.cmd")
      prefixes.add(line.slice(0, line.indexOf(" ", end) + 1))
    }
  }
  assert.equal(prefixes.size, 1, `every hook must share one dispatcher prefix: ${[...prefixes].join(" | ")}`)
  return [...prefixes][0]
}

async function pluginRootNamed(name) {
  const parent = await mkdtemp(join(tmpdir(), "omo-dispatch-"))
  const pluginRoot = join(parent, name)
  const scripts = join(pluginRoot, "components", "bootstrap", "scripts")
  await mkdir(scripts, { recursive: true })
  await copyFile(join(root, "components", "bootstrap", "scripts", "node-dispatch.cmd"), join(scripts, "node-dispatch.cmd"))
  await mkdir(join(pluginRoot, "components", "probe"), { recursive: true })
  await writeFile(join(pluginRoot, "components", "probe", "cli.js"), PROBE_CLI)
  return { parent, pluginRoot }
}

// Codex runs commandWindows as one line through a shell; both forms a host uses are covered.
const SHELLS = {
  cmd: (line) => [process.env.ComSpec ?? "cmd.exe", ["/d", "/c", line]],
  // -Command reports 1 for a failed native command unless the script exits with its code.
  powershell: (line) => ["powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `${line}; exit $LASTEXITCODE`]],
}

for (const name of ROOT_NAMES) {
  for (const [shell, argv] of Object.entries(SHELLS)) {
    test(
      `#given a plugin root named "${name}" #when a hook runs through ${shell} #then node-dispatch.cmd starts the plugin target with its arguments, stdin and exit code`,
      { skip: process.platform !== "win32" },
      async () => {
        // given
        const prefix = await shippedDispatchPrefix()
        const { parent, pluginRoot } = await pluginRootNamed(name)
        try {
          const line = `${prefix.replace("${PLUGIN_ROOT}", pluginRoot)}components\\probe\\cli.js hook pre-tool-use`
          const [file, args] = argv(line)

          // when
          const result = spawnSync(file, args, {
            cwd: parent,
            encoding: "utf8",
            env: { ...process.env, NODE_REPL_NODE_PATH: process.execPath },
            input: '{"hook_event_name":"PreToolUse"}',
            windowsHide: true,
            windowsVerbatimArguments: shell === "cmd",
          })

          // then
          assert.equal(result.status, 7, `line: ${line}\nstdout: ${result.stdout}\nstderr: ${result.stderr}`)
          assert.deepEqual(JSON.parse(result.stdout), {
            node: process.execPath,
            args: ["hook", "pre-tool-use"],
            input: '{"hook_event_name":"PreToolUse"}',
          })
        } finally {
          await rm(parent, { recursive: true, force: true })
        }
      },
    )
  }
}
