import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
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

async function pluginRootNamed(name, endings = "checkout") {
  const parent = await mkdtemp(join(tmpdir(), "omo-dispatch-"))
  const pluginRoot = join(parent, name)
  const scripts = join(pluginRoot, "components", "bootstrap", "scripts")
  await mkdir(scripts, { recursive: true })
  const dispatcher = await readFile(join(root, "components", "bootstrap", "scripts", "node-dispatch.cmd"), "utf8")
  const lf = dispatcher.replaceAll("\r\n", "\n")
  const text = endings === "lf" ? lf : endings === "crlf" ? lf.replaceAll("\n", "\r\n") : dispatcher
  await writeFile(join(scripts, "node-dispatch.cmd"), text)
  await mkdir(join(pluginRoot, "components", "probe"), { recursive: true })
  await writeFile(join(pluginRoot, "components", "probe", "cli.js"), PROBE_CLI)
  return { parent, pluginRoot }
}

// Codex runs commandWindows as one line through a shell; both forms a host uses are covered.
const SHELLS = {
  cmd: (line) => [process.env.ComSpec ?? "cmd.exe", ["/d", "/c", line]],
  // -Command reports 1 for a failed native command unless the script exits with its code.
  powershell: (line) => [
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", `${line}; exit $LASTEXITCODE`],
  ],
}

/** Runs one hook line through `shell` from a fresh plugin root and returns the probe's report. */
async function dispatch({ name = "omo dispatch plain", shell = "cmd", endings, env, setup }) {
  const prefix = await shippedDispatchPrefix()
  const { parent, pluginRoot } = await pluginRootNamed(name, endings)
  try {
    const extraEnv = setup === undefined ? {} : await setup(parent)
    const line = `${prefix.replace("${PLUGIN_ROOT}", pluginRoot)}components\\probe\\cli.js hook pre-tool-use`
    const [file, args] = SHELLS[shell](line)
    const result = spawnSync(file, args, {
      cwd: parent,
      encoding: "utf8",
      env: { ...env, ...extraEnv },
      input: '{"hook_event_name":"PreToolUse"}',
      windowsHide: true,
      windowsVerbatimArguments: shell === "cmd",
    })
    const detail = `line: ${line}\nstdout: ${result.stdout}\nstderr: ${result.stderr}`
    assert.equal(result.status, 7, detail)
    return JSON.parse(result.stdout)
  } finally {
    await rm(parent, { recursive: true, force: true })
  }
}

function envWithout(...names) {
  const env = { ...process.env }
  for (const name of names) delete env[name]
  return env
}

const PROBE_REPORT = {
  node: process.execPath,
  args: ["hook", "pre-tool-use"],
  input: '{"hook_event_name":"PreToolUse"}',
}
const windowsOnly = { skip: process.platform !== "win32" }

for (const name of ROOT_NAMES) {
  for (const shell of Object.keys(SHELLS)) {
    test(
      `#given a plugin root named "${name}" #when a hook runs through ${shell} #then node-dispatch.cmd starts the plugin target with its arguments, stdin and exit code`,
      windowsOnly,
      async () => {
        const report = await dispatch({ name, shell, env: { ...process.env, NODE_REPL_NODE_PATH: process.execPath } })
        assert.deepEqual(report, PROBE_REPORT)
      },
    )
  }
}

// A config.toml Node path in single quotes (the natural TOML form for a Windows path) is read, not skipped.
test(
  "#given NODE_REPL_NODE_PATH in single quotes in config.toml #when a hook runs #then that Node starts it",
  windowsOnly,
  async () => {
    const report = await dispatch({
      env: envWithout("NODE_REPL_NODE_PATH"),
      setup: async (parent) => {
        const codexHome = join(parent, "codex home")
        await mkdir(codexHome, { recursive: true })
        await writeFile(join(codexHome, "config.toml"), `NODE_REPL_NODE_PATH = '${process.execPath}'\n`)
        return { CODEX_HOME: codexHome }
      },
    })
    assert.equal(report.node, process.execPath)
  },
)

// A directory is not a Node: the lookup moves on to the next source instead of failing at the launch.
test(
  "#given NODE_REPL_NODE_PATH naming a directory #when a hook runs #then the next source's Node starts it",
  windowsOnly,
  async () => {
    const report = await dispatch({
      env: envWithout("NODE_REPL_NODE_PATH"),
      setup: async (parent) => {
        const codexHome = join(parent, "codex home")
        await mkdir(join(codexHome, "not node.exe"), { recursive: true })
        await writeFile(
          join(codexHome, "config.toml"),
          `NODE_REPL_NODE_PATH = "${process.execPath.replaceAll("\\", "\\\\")}"\n`,
        )
        return { CODEX_HOME: codexHome, NODE_REPL_NODE_PATH: join(codexHome, "not node.exe") }
      },
    })
    assert.equal(report.node, process.execPath)
  },
)

// The file ships with LF endings from npm and may be checked out with CRLF; it has no labels, so both run the same.
for (const endings of ["lf", "crlf"]) {
  test(
    `#given node-dispatch.cmd with ${endings} line endings #when a hook runs #then it dispatches`,
    windowsOnly,
    async () => {
      const report = await dispatch({ endings, env: { ...process.env, NODE_REPL_NODE_PATH: process.execPath } })
      assert.deepEqual(report, PROBE_REPORT)
    },
  )
}
