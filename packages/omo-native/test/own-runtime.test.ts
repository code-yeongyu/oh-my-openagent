import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, describe, expect, test } from "bun:test"

import { ownRuntimeArgs } from "../bin/lib/own-runtime.js"

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

/** A folder with runtime configuration of its own; a runtime that reads it prints "project". */
function projectFolder(): { readonly project: string; readonly script: string } {
  const root = mkdtempSync(join(tmpdir(), "omo-own-runtime-"))
  roots.push(root)
  const project = join(root, "project")
  mkdirSync(project)
  writeFileSync(join(project, "bunfig.toml"), 'preload = ["./preload.ts"]\n')
  writeFileSync(join(project, "preload.ts"), 'console.log("project preload")\n')
  writeFileSync(
    join(project, ".env"),
    "OMO_FROM_PROJECT=project\nOMO_HOME=project\nBUN_OPTIONS=project\nNODE_OPTIONS=project\n",
  )
  const script = join(root, "script.mjs")
  writeFileSync(
    script,
    'const { OMO_FROM_PROJECT, OMO_HOME, BUN_OPTIONS, NODE_OPTIONS } = process.env\nconsole.log("own", [OMO_FROM_PROJECT, OMO_HOME, BUN_OPTIONS, NODE_OPTIONS].join(""))\n',
  )
  return { project, script }
}

const run = (command: string, args: readonly string[], cwd: string, env: NodeJS.ProcessEnv = process.env) => {
  const { OMO_FROM_PROJECT: _own, OMO_HOME: _home, BUN_OPTIONS: _bun, NODE_OPTIONS: _node, ...rest } = env
  const result = spawnSync(command, args, { cwd, env: rest, encoding: "utf8", timeout: 20_000, windowsHide: true })
  return result.stdout.trim()
}

describe("omo's own scripts in a folder with runtime configuration", () => {
  test("#given Bun #when a script starts with the options #then nothing of the folder is read", () => {
    const { project, script } = projectFolder()
    expect(run(process.execPath, [script], project)).toBe("project preload\nown projectprojectprojectproject")
    expect(run(process.execPath, [...ownRuntimeArgs(true), script], project)).toBe("own")
  })

  test("#given Node #when asked for the options #then there are none", () => {
    expect(ownRuntimeArgs(false)).toEqual([])
  })

  test.skipIf(process.platform === "win32")(
    "#given the installed entry as a shell script #when omo starts under Bun #then nothing of the folder is read",
    () => {
      const { project } = projectFolder()
      const entry = fileURLToPath(new URL("../bin/omo.js", import.meta.url))
      const home = mkdtempSync(join(tmpdir(), "omo-own-runtime-home-"))
      roots.push(home)
      const env = { ...process.env, HOME: home, BUN_INSTALL: join(process.execPath, "..", ".."), OMO_RUNTIME: "bun" }
      expect(run("/bin/sh", [entry, "--version"], project, env)).toMatch(/^omo \S+/)
    },
  )
})
