import assert from "node:assert/strict"
import { rm } from "node:fs/promises"
import test from "node:test"

import { readAggregateHookManifests } from "./aggregate-plugin-fixture.mjs"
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

// Each parallel Bash call fires the git-bash PreToolUse hook, so a turn starts several dispatchers at once, and each
// must finish inside that hook's timeout. Measured per host shell; the numbers go to the test log.
const BURST_SIZE = 15

async function preToolUseTimeoutMs() {
  for (const manifest of await readAggregateHookManifests()) {
    if (!manifest.source.endsWith("pre-tool-use-recommending-git-bash-mcp.json")) continue
    const timeout = manifest.hooks.hooks.PreToolUse[0].hooks[0].timeout
    assert.equal(typeof timeout, "number")
    return timeout * 1000
  }
  throw new Error("pre-tool-use-recommending-git-bash-mcp.json not found")
}

const summary = (values) => {
  const sorted = [...values].sort((a, b) => a - b)
  return { median: Math.round(sorted[Math.floor(sorted.length / 2)]), max: Math.round(sorted.at(-1)) }
}

for (const shell of Object.keys(SHELLS)) {
  test(
    `#given ${BURST_SIZE} hooks started at once through ${shell} #when they run #then each finishes inside the PreToolUse timeout`,
    windowsOnly,
    async (t) => {
      const budget = await preToolUseTimeoutMs()
      const { parent, pluginRoot } = await pluginRootNamed("omo dispatch R&D x")
      try {
        const line = await hookLine(pluginRoot)
        const runs = await Promise.all(
          Array.from({ length: BURST_SIZE }, () => runHookLine({ line, shell, cwd: parent, env: NODE_ENV() })),
        )
        for (const run of runs) assert.equal(run.status, 7, `stdout: ${run.stdout}\nstderr: ${run.stderr}`)
        const { median, max } = summary(runs.map((run) => run.ms))
        const over = runs.filter((run) => run.ms >= budget).length
        const measured = `HOOK_BURST shell=${shell} n=${BURST_SIZE} median_ms=${median} max_ms=${max} budget_ms=${budget} over=${over}`
        t.diagnostic(measured)
        console.log(measured)
        assert.equal(over, 0, measured)
      } finally {
        await rm(parent, { recursive: true, force: true })
      }
    },
  )
}
