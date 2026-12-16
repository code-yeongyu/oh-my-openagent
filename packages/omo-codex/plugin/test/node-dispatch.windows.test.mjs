import assert from "node:assert/strict"
import { mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import test from "node:test"

import {
  PROBE_ARGS,
  PROBE_INPUT,
  SHELLS,
  dispatch,
  hookLine,
  pluginRootNamed,
  runHookLine,
  windowsOnly,
} from "./node-dispatch-fixture.mjs"

// Runs a hook's real commandWindows line through node-dispatch.ps1 from plugin roots whose names carry the characters
// cmd.exe treats specially (& ( ) @ ^ %), with and without a space: PowerShell passes an argument without whitespace
// to a native program unquoted, so the rows without a space are the ones a re-parse by cmd.exe would split.
// Config and PATH discovery of Node: node-dispatch-discovery.windows.test.mjs.
const ROOT_NAMES = [
  "R&D",
  "a^b",
  "x(y)",
  "omo dispatch R&D x",
  "omo dispatch a (b)",
  "omo dispatch c^d @e",
  "omo dispatch x&y (z) ^w @v",
  "omo dispatch 100% !x",
  "omo dispatch plain",
]

// `$` and a backtick are plain characters to cmd.exe, so a root holding them dispatches through the default cmd host.
// A PowerShell -Command host would expand them inside the line's double-quoted path before powershell.exe starts, so
// such roots are unsupported there (see the header of node-dispatch.ps1); these rows run through cmd only.
const CMD_ONLY_ROOT_NAMES = ["omo dispatch $team", "omo$x", "omo dispatch a`b"]

const PROBE_REPORT = { node: process.execPath, args: PROBE_ARGS, input: PROBE_INPUT }
const NODE_ENV = () => ({ ...process.env, NODE_REPL_NODE_PATH: process.execPath })

for (const name of ROOT_NAMES) {
  for (const shell of Object.keys(SHELLS)) {
    test(
      `#given a plugin root named "${name}" #when a hook runs through ${shell} #then node-dispatch.ps1 starts the plugin target with its arguments, stdin and exit code`,
      windowsOnly,
      async () => {
        const report = await dispatch({ name, shell, env: NODE_ENV() })
        assert.deepEqual(report, PROBE_REPORT)
      },
    )
  }
}

for (const name of CMD_ONLY_ROOT_NAMES) {
  test(
    `#given a plugin root named "${name}" #when a hook runs through cmd #then node-dispatch.ps1 starts the plugin target with its arguments, stdin and exit code`,
    windowsOnly,
    async () => {
      const report = await dispatch({ name, shell: "cmd", env: NODE_ENV() })
      assert.deepEqual(report, PROBE_REPORT)
    },
  )
}

// A target must stay inside the plugin root. Each refused form names a real probe outside the root (or one the root
// would resolve to without the guard), so a dispatcher that dropped its check would start Node: exit 7 and a report on
// stdout for the `..` forms, a Node error for the rooted ones. Neither is the dispatcher's own refusal.
const OUTSIDE = (parent) => join(parent, "outside", "cli.js")
const REFUSED_TARGETS = [
  { form: "a parent segment", target: () => "..\\outside\\cli.js" },
  { form: "a nested parent segment", target: () => "components\\..\\..\\outside\\cli.js" },
  { form: "forward-slash parent segments", target: () => "../outside/cli.js" },
  { form: "a drive-absolute path", target: (parent) => OUTSIDE(parent) },
  { form: "a root-relative path", target: () => "\\outside\\cli.js" },
]

for (const { form, target } of REFUSED_TARGETS) {
  for (const shell of Object.keys(SHELLS)) {
    test(
      `#given a hook target with ${form} #when it runs through ${shell} #then node-dispatch.ps1 exits 2 without starting Node`,
      windowsOnly,
      async () => {
        const { parent, pluginRoot } = await pluginRootNamed("omo dispatch plain")
        try {
          await mkdir(join(parent, "outside"), { recursive: true })
          await writeFile(OUTSIDE(parent), await readFile(join(pluginRoot, "components", "probe", "cli.js"), "utf8"))
          const line = await hookLine(pluginRoot, target(parent))
          const run = await runHookLine({ line, shell, cwd: parent, env: NODE_ENV() })
          const detail = `line: ${line}\nstatus: ${run.status}\nstdout: ${run.stdout}\nstderr: ${run.stderr}`
          assert.equal(run.status, 2, detail)
          assert.equal(run.stdout, "", detail)
          assert.match(run.stderr, /needs a plugin-relative target/, detail)
        } finally {
          await rm(parent, { recursive: true, force: true })
        }
      },
    )
  }
}

// The file ships with LF endings from npm and may be checked out with CRLF; PowerShell reads both.
for (const endings of ["lf", "crlf"]) {
  test(
    `#given node-dispatch.ps1 with ${endings} line endings #when a hook runs #then it dispatches`,
    windowsOnly,
    async () => {
      const report = await dispatch({ endings, env: NODE_ENV() })
      assert.deepEqual(report, PROBE_REPORT)
    },
  )
}

// Each parallel Bash call fires the git-bash PreToolUse hook, so a turn starts several dispatchers at once. The
// contract is that every one of them dispatches its own payload exactly once: none dropped, none duplicated, none
// handed another hook's stdin. Wall-clock time is reported, not asserted: a shared hosted runner's PowerShell startup
// alone varies past the hook's timeout (#16745), so a latency bound here measures the runner, not the dispatcher.
// BURST_HANG_MS only stops a hung dispatcher from holding the job.
const BURST_SIZE = 15
const BURST_HANG_MS = 180_000

const summary = (values) => {
  const sorted = [...values].sort((a, b) => a - b)
  return { median: Math.round(sorted[Math.floor(sorted.length / 2)]), max: Math.round(sorted.at(-1)) }
}

for (const shell of Object.keys(SHELLS)) {
  test(
    `#given ${BURST_SIZE} hooks started at once through ${shell} #when they run #then each dispatches its own payload exactly once`,
    { ...windowsOnly, timeout: BURST_HANG_MS },
    async (t) => {
      const { parent, pluginRoot } = await pluginRootNamed("omo dispatch R&D x")
      try {
        const line = await hookLine(pluginRoot)
        const inputs = Array.from({ length: BURST_SIZE }, (_, burst) =>
          JSON.stringify({ hook_event_name: "PreToolUse", burst }),
        )
        const runs = await Promise.all(
          inputs.map((input) => runHookLine({ line, shell, cwd: parent, env: NODE_ENV(), input })),
        )
        const { median, max } = summary(runs.map((run) => run.ms))
        const measured = `HOOK_BURST shell=${shell} n=${BURST_SIZE} median_ms=${median} max_ms=${max}`
        t.diagnostic(measured)
        console.log(measured)
        runs.forEach((run, index) => {
          const detail = `hook ${index}: status ${run.status}\nstdout: ${run.stdout}\nstderr: ${run.stderr}`
          assert.equal(run.status, 7, detail)
          const reports = run.stdout.trim().split(/\r?\n/)
          assert.equal(reports.length, 1, detail)
          assert.deepEqual(
            JSON.parse(reports[0]),
            { node: process.execPath, args: PROBE_ARGS, input: inputs[index] },
            detail,
          )
        })
      } finally {
        await rm(parent, { recursive: true, force: true })
      }
    },
  )
}
