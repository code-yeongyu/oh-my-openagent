import assert from "node:assert/strict"
import test from "node:test"

import { PROBE_ARGS, PROBE_INPUT, SHELLS, dispatch, windowsOnly } from "./node-dispatch-fixture.mjs"

// Runs a hook's real commandWindows line through node-dispatch.cmd from plugin roots whose names carry the characters
// `cmd /c` treats specially (& ( ) @ ^), with and without a space: a profile folder like `R&D x`, `John (Work)` or
// `R&D`. PowerShell passes an argument without whitespace to a native program unquoted, so the roots without a space
// reach cmd with no quotes around the path.
// Config and PATH discovery of Node: node-dispatch-discovery.windows.test.mjs.
const ROOT_NAMES = [
  "omo dispatch R&D x",
  "omo dispatch a (b)",
  "omo dispatch c^d @e",
  "omo dispatch x&y (z) ^w @v",
  "omo dispatch 100% !x",
  "omo dispatch plain",
  "R&D",
  "a^b",
  "x(y)",
]

const PROBE_REPORT = { node: process.execPath, args: PROBE_ARGS, input: PROBE_INPUT }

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
