import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { realpathSync } from "node:fs"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { collectCommandHooks, readAggregateHookManifests, root } from "./aggregate-plugin-fixture.mjs"

// Runs a hook's real commandWindows line through node-dispatch.ps1 from a fresh plugin root; shared by the Windows
// dispatcher suites (node-dispatch.windows.test.mjs, node-dispatch-discovery.windows.test.mjs).

const PROBE_CLI =
  'let input = ""\nprocess.stdin.on("data", (chunk) => { input += chunk })\nprocess.stdin.on("end", () => { console.log(JSON.stringify({ node: process.execPath, args: process.argv.slice(2), input })); process.exit(7) })\n'

export const PROBE_ARGS = ["hook", "pre-tool-use"]
export const PROBE_INPUT = '{"hook_event_name":"PreToolUse"}'
export const windowsOnly = { skip: process.platform !== "win32" }

async function shippedDispatchPrefix() {
  const prefixes = new Set()
  for (const manifest of await readAggregateHookManifests()) {
    for (const { handler } of collectCommandHooks(manifest.hooks, manifest.source)) {
      const line = handler.commandWindows
      if (typeof line !== "string" || !line.includes("node-dispatch.ps1")) continue
      // Everything up to the plugin-relative target: the dispatcher path, its closing quote and the space after it.
      const end = line.indexOf("node-dispatch.ps1")
      prefixes.add(line.slice(0, line.indexOf(" ", end) + 1))
    }
  }
  assert.equal(prefixes.size, 1, `every hook must share one dispatcher prefix: ${[...prefixes].join(" | ")}`)
  return [...prefixes][0]
}

/** A plugin root named `name` holding the shipped dispatcher (with the given line endings) and a probe target. */
export async function pluginRootNamed(name, endings = "checkout") {
  // The long form of the temp root: a runner's may be an 8.3 name, and a started Node reports the long one.
  const parent = await mkdtemp(join(realpathSync.native(tmpdir()), "omo-dispatch-"))
  const pluginRoot = join(parent, name)
  const scripts = join(pluginRoot, "components", "bootstrap", "scripts")
  await mkdir(scripts, { recursive: true })
  const dispatcher = await readFile(join(root, "components", "bootstrap", "scripts", "node-dispatch.ps1"), "utf8")
  const lf = dispatcher.replaceAll("\r\n", "\n")
  const text = endings === "lf" ? lf : endings === "crlf" ? lf.replaceAll("\n", "\r\n") : dispatcher
  await writeFile(join(scripts, "node-dispatch.ps1"), text)
  await mkdir(join(pluginRoot, "components", "probe"), { recursive: true })
  await writeFile(join(pluginRoot, "components", "probe", "cli.js"), PROBE_CLI)
  return { parent, pluginRoot }
}

/** The shipped commandWindows line for the probe target, with `${PLUGIN_ROOT}` put in the way Codex does (as text). */
export async function hookLine(pluginRoot) {
  const prefix = await shippedDispatchPrefix()
  return `${prefix.replace("${PLUGIN_ROOT}", pluginRoot)}components\\probe\\cli.js ${PROBE_ARGS.join(" ")}`
}

// Codex runs commandWindows as one line through a shell: %COMSPEC% /C "<line>" by default (raw quoting, as its
// build_command does), or a configured PowerShell -Command. Both are covered. Each shell is started by absolute path:
// a case may plant powershell.exe in the working directory, and a bare name would start that decoy as the host shell.
const SYSTEM32 = join(process.env.SystemRoot ?? "C:\\Windows", "System32")
export const SHELLS = {
  cmd: (line) => [process.env.ComSpec ?? join(SYSTEM32, "cmd.exe"), ["/d", "/c", `"${line}"`]],
  // -Command reports 1 for a failed native command unless the script exits with its code.
  powershell: (line) => [
    join(SYSTEM32, "WindowsPowerShell", "v1.0", "powershell.exe"),
    ["-NoProfile", "-NonInteractive", "-Command", `${line}; exit $LASTEXITCODE`],
  ],
}

/** Runs `line` through `shell` from `cwd` with the probe payload on stdin; resolves with status, output and duration. */
export function runHookLine({ line, shell, cwd, env }) {
  const [file, args] = SHELLS[shell](line)
  const started = performance.now()
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, {
      cwd,
      env,
      windowsHide: true,
      windowsVerbatimArguments: shell === "cmd",
    })
    let stdout = ""
    let stderr = ""
    child.stdout.setEncoding("utf8").on("data", (chunk) => (stdout += chunk))
    child.stderr.setEncoding("utf8").on("data", (chunk) => (stderr += chunk))
    child.on("error", reject)
    child.on("close", (status) => resolve({ status, stdout, stderr, ms: performance.now() - started }))
    child.stdin.end(PROBE_INPUT)
  })
}

/**
 * Runs one hook line through `shell` from a fresh plugin root (the hook's working directory is the root's parent)
 * and returns the probe's report. `setup(parent)` may prepare that directory and returns extra environment.
 */
export async function dispatch({ name = "omo dispatch plain", shell = "cmd", endings, env, setup }) {
  const { parent, pluginRoot } = await pluginRootNamed(name, endings)
  try {
    const extraEnv = setup === undefined ? {} : await setup(parent)
    const line = await hookLine(pluginRoot)
    const result = await runHookLine({ line, shell, cwd: parent, env: { ...env, ...extraEnv } })
    const detail = `line: ${line}\nstdout: ${result.stdout}\nstderr: ${result.stderr}`
    assert.equal(result.status, 7, detail)
    return JSON.parse(result.stdout)
  } finally {
    await rm(parent, { recursive: true, force: true })
  }
}
