import assert from "node:assert/strict"
import { copyFile, link, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, win32 } from "node:path"
import test from "node:test"

import { PROBE_ARGS, PROBE_INPUT, dispatch, windowsOnly } from "./node-dispatch-fixture.mjs"

// How node-dispatch.ps1 finds Node when NODE_REPL_NODE_PATH is not in the environment. Each case runs on an isolated
// host: Program Files, LocalAppData and PATH (System32 and Windows PowerShell only) hold no Node, so the runtime the case places can be reached only through
// the source under test, and the report names the executable that ran. The hook's working directory (a project)
// holds node.exe, where.exe, findstr.exe, powershell.exe and pwsh.exe decoys, and a decoy directory holding
// powershell.exe and pwsh.exe leads PATH. Every decoy is a Node copy: every Node process appends its executable to a
// log through NODE_OPTIONS, and a decoy started as PowerShell fails on -NoProfile, so a decoy that runs is caught.

const SYSTEM_ROOT = process.env.SystemRoot ?? "C:\\Windows"
const SYSTEM32 = join(SYSTEM_ROOT, "System32")
const WINDOWS_POWERSHELL = join(SYSTEM32, "WindowsPowerShell", "v1.0")

/** Places a copy of this test's node.exe at `path` (a hard link when the volume allows it). */
async function placeNode(path) {
  await mkdir(dirname(path), { recursive: true })
  await link(process.execPath, path).catch(() => copyFile(process.execPath, path))
  return path
}

/** Runs one hook on an isolated host and returns the probe's report plus every Node executable that started. */
async function dispatchIsolated(prepare, shell = "cmd") {
  const logDir = await mkdtemp(join(tmpdir(), "omo-dispatch-ran-"))
  try {
    assert.doesNotMatch(logDir, /\s/, "NODE_OPTIONS takes the preload path unquoted")
    const preload = join(logDir, "ran.cjs")
    const ran = join(logDir, "ran.log")
    await writeFile(
      preload,
      'require("node:fs").appendFileSync(process.env.OMO_DISPATCH_RAN, process.execPath + "\\n")\n',
    )
    const report = await dispatch({
      shell,
      env: {},
      setup: async (parent) => {
        for (const decoy of ["node.exe", "where.exe", "findstr.exe", "powershell.exe", "pwsh.exe"]) {
          await placeNode(join(parent, decoy))
        }
        const decoyPath = join(parent, "decoy path")
        for (const decoy of ["powershell.exe", "pwsh.exe"]) await placeNode(join(decoyPath, decoy))
        const empty = join(parent, "no node here")
        const codexHome = join(parent, "codex home")
        await mkdir(empty, { recursive: true })
        await mkdir(codexHome, { recursive: true })
        const base = {
          SystemRoot: SYSTEM_ROOT,
          ComSpec: process.env.ComSpec ?? join(SYSTEM32, "cmd.exe"),
          // Every Windows session carries PATHEXT, and PowerShell decides by it whether a path is a program: without it
          // a -Command host shell opens powershell.exe as a document (ShellExecute), returns 0 at once and leaves the hook
          // running in this directory. cmd runs an .exe either way, which is why only the PowerShell case showed it.
          PATHEXT: process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD;.VBS;.VBE;.JS;.JSE;.WSF;.WSH;.MSC",
          PATH: `${decoyPath};${SYSTEM32};${WINDOWS_POWERSHELL}`,
          ProgramFiles: empty,
          LOCALAPPDATA: empty,
          USERPROFILE: empty,
          CODEX_HOME: codexHome,
          OMO_DISPATCH_RAN: ran,
          NODE_OPTIONS: `--require=${preload.replaceAll("\\", "/")}`,
        }
        return { ...base, ...(await prepare({ parent, codexHome, base })) }
      },
    })
    const started = (await readFile(ran, "utf8"))
      .trim()
      .split(/\r?\n/)
      .map((path) => win32.normalize(path))
    return { report: { ...report, node: win32.normalize(report.node) }, started }
  } finally {
    await rm(logDir, { recursive: true, force: true })
  }
}

function assertOnlyRuntimeRan({ report, started }, runtime) {
  assert.deepEqual(report, { node: runtime, args: PROBE_ARGS, input: PROBE_INPUT })
  assert.deepEqual(started, [runtime], "only the selected runtime may start; no workspace decoy")
}

const tomlBasic = (path) => `"${path.replaceAll("\\", "\\\\")}"`
const tomlLiteral = (path) => `'${path}'`

// A TOML literal string cannot hold an apostrophe; a basic string can, and the folder name checks it is kept.
const CONFIG_CASES = [
  { style: "double quotes", folder: "config node O'x", value: tomlBasic, trailing: "" },
  {
    style: "double quotes and a trailing comment",
    folder: "config node O'x",
    value: tomlBasic,
    trailing: " # Codex Node",
  },
  { style: "single quotes", folder: "config node", value: tomlLiteral, trailing: "" },
  {
    style: "single quotes and a trailing comment",
    folder: "config node",
    value: tomlLiteral,
    trailing: ' # "Codex" Node',
  },
]

for (const { style, folder, value, trailing } of CONFIG_CASES) {
  test(
    `#given NODE_REPL_NODE_PATH in config.toml in ${style} #when a hook runs #then that Node starts it and no workspace decoy runs`,
    windowsOnly,
    async () => {
      let runtime
      const outcome = await dispatchIsolated(async ({ parent, codexHome }) => {
        runtime = await placeNode(join(parent, folder, "node.exe"))
        await writeFile(
          join(codexHome, "config.toml"),
          `model = "x"\nNODE_REPL_NODE_PATH = ${value(runtime)}${trailing}\n`,
        )
        return {}
      })
      assertOnlyRuntimeRan(outcome, runtime)
    },
  )
}

// A directory is not a Node: the lookup moves on to the next source instead of failing at the launch.
test(
  "#given NODE_REPL_NODE_PATH naming a directory #when a hook runs #then the config.toml Node starts it",
  windowsOnly,
  async () => {
    let runtime
    const outcome = await dispatchIsolated(async ({ parent, codexHome }) => {
      runtime = await placeNode(join(parent, "config node", "node.exe"))
      await mkdir(join(codexHome, "not node.exe"), { recursive: true })
      await writeFile(join(codexHome, "config.toml"), `NODE_REPL_NODE_PATH = ${tomlBasic(runtime)}\n`)
      return { NODE_REPL_NODE_PATH: join(codexHome, "not node.exe") }
    })
    assertOnlyRuntimeRan(outcome, runtime)
  },
)

for (const shell of ["cmd", "powershell"]) {
  test(
    `#given Node only on PATH and decoys in the working directory and ahead on PATH #when a hook runs through ${shell} #then the PATH Node starts it and no decoy runs`,
    windowsOnly,
    async () => {
      let runtime
      const outcome = await dispatchIsolated(async ({ parent, base }) => {
        runtime = await placeNode(join(parent, "path node", "node.exe"))
        return { PATH: `${dirname(runtime)};${base.PATH}` }
      }, shell)
      assertOnlyRuntimeRan(outcome, runtime)
    },
  )
}
