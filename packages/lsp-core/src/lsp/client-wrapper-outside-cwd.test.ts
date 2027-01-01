import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, parse } from "node:path"
import { afterEach, describe, expect, it } from "bun:test"

import { createStandaloneMcpRequestContext, runWithRequestContext } from "../request-context.js"
import { findWorkspaceRoot, resolveReadablePathInsideContext, resolvePathInsideContext } from "./client-wrapper.js"
import { LspInvalidPathError } from "./errors.js"
import { isSharedRoot } from "./outside-context-workspace.js"

const tempDirectories: string[] = []
const originalEnv = { ...process.env }
const originalPlatform = process.platform

afterEach(() => {
  for (const key of ["HOME", "USERPROFILE", "TMPDIR", "TEMP", "TMP"]) {
    if (originalEnv[key] === undefined) delete process.env[key]
    else process.env[key] = originalEnv[key]
  }
  Object.defineProperty(process, "platform", { value: originalPlatform })
  for (const directory of tempDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true })
  }
})

function tempRoot(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix))
  tempDirectories.push(root)
  return root
}

describe("LSP read-only access outside request cwd", () => {
  it("#given an absolute file outside cwd #when resolving a read path #then returns the canonical path", () => {
    const root = tempRoot("lsp-outcwd-root-")
    const outside = tempRoot("lsp-outcwd-outside-")
    const outsideFile = join(outside, "probe.ts")
    writeFileSync(outsideFile, "export const value = 1;\n")

    const resolved = runWithRequestContext(createStandaloneMcpRequestContext({ cwd: root }), () =>
      resolveReadablePathInsideContext(outsideFile),
    )

    expect(resolved).toBe(realpathSync(outsideFile))
  })

  it("#given an outside file inside its own marked project #when inferring workspace #then uses that project root", () => {
    const root = tempRoot("lsp-outcwd-marker-root-")
    const outside = tempRoot("lsp-outcwd-marker-outside-")
    mkdirSync(join(outside, ".git"), { recursive: true })
    mkdirSync(join(outside, "src"), { recursive: true })
    const outsideFile = join(outside, "src", "probe.ts")
    writeFileSync(outsideFile, "export const value = 1;\n")

    const workspace = runWithRequestContext(createStandaloneMcpRequestContext({ cwd: root }), () =>
      findWorkspaceRoot(outsideFile),
    )

    expect(workspace).toBe(realpathSync(outside))
  })

  it("#given an outside file without any marker #when inferring workspace #then falls back to its own directory", () => {
    const root = tempRoot("lsp-outcwd-nomarker-root-")
    const outside = tempRoot("lsp-outcwd-nomarker-outside-")
    const outsideFile = join(outside, "probe.ts")
    writeFileSync(outsideFile, "export const value = 1;\n")

    const workspace = runWithRequestContext(createStandaloneMcpRequestContext({ cwd: root }), () =>
      findWorkspaceRoot(outsideFile),
    )

    expect(workspace).toBe(realpathSync(outside))
  })

  for (const marker of ["package.json", ".git"]) {
    it(`#given a ${marker} directly in home #when inferring the workspace of a file in the agent dir #then uses the file's own directory (#16434)`, () => {
      const root = tempRoot("lsp-outcwd-home-root-")
      const home = tempRoot("lsp-outcwd-home-")
      if (marker === ".git") mkdirSync(join(home, marker))
      else writeFileSync(join(home, marker), "{}\n")
      const agentDir = join(home, ".omo", "agent")
      mkdirSync(agentDir, { recursive: true })
      const file = join(agentDir, "keybindings.json")
      writeFileSync(file, "{}\n")
      process.env["HOME"] = home
      process.env["USERPROFILE"] = home

      const workspace = runWithRequestContext(createStandaloneMcpRequestContext({ cwd: root }), () =>
        findWorkspaceRoot(file),
      )

      expect(workspace).toBe(realpathSync(agentDir))
    })
  }

  it("#given a marked home #when inferring the workspace of a file in a directory that does not exist #then names that directory, never home (#16434)", () => {
    const root = tempRoot("lsp-outcwd-missing-root-")
    const home = tempRoot("lsp-outcwd-missing-")
    writeFileSync(join(home, "package.json"), "{}\n")
    process.env["HOME"] = home
    process.env["USERPROFILE"] = home

    const workspace = runWithRequestContext(createStandaloneMcpRequestContext({ cwd: root }), () =>
      findWorkspaceRoot(join(home, "missing", "deep", "probe.json")),
    )

    expect(workspace).toBe(join(realpathSync(home), "missing", "deep"))
  })

  it("#given a file directly in home #when inferring workspace #then uses its own directory, which is home", () => {
    const root = tempRoot("lsp-outcwd-homefile-root-")
    const home = tempRoot("lsp-outcwd-homefile-")
    writeFileSync(join(home, "probe.json"), "{}\n")
    process.env["HOME"] = home
    process.env["USERPROFILE"] = home

    const workspace = runWithRequestContext(createStandaloneMcpRequestContext({ cwd: root }), () =>
      findWorkspaceRoot(join(home, "probe.json")),
    )

    expect(workspace).toBe(realpathSync(home))
  })

  it.skipIf(process.platform === "win32")(
    "#given HOME is a symlink loop #when inferring the workspace of a marked project #then still uses the project root",
    () => {
      const root = tempRoot("lsp-outcwd-loop-root-")
      const project = tempRoot("lsp-outcwd-loop-")
      writeFileSync(join(project, "package.json"), "{}\n")
      const loop = join(root, "loop")
      symlinkSync(loop, loop)
      process.env["HOME"] = loop

      const workspace = runWithRequestContext(createStandaloneMcpRequestContext({ cwd: root }), () =>
        findWorkspaceRoot(join(project, "probe.ts")),
      )

      expect(workspace).toBe(realpathSync(project))
    },
  )

  it("#given a marked project below a marked home #when inferring workspace #then uses the project root", () => {
    const root = tempRoot("lsp-outcwd-homeproject-root-")
    const home = tempRoot("lsp-outcwd-homeproject-")
    writeFileSync(join(home, "package.json"), "{}\n")
    const project = join(home, "work", "app")
    mkdirSync(join(project, "src"), { recursive: true })
    writeFileSync(join(project, "package.json"), "{}\n")
    process.env["HOME"] = home
    process.env["USERPROFILE"] = home

    const workspace = runWithRequestContext(createStandaloneMcpRequestContext({ cwd: root }), () =>
      findWorkspaceRoot(join(project, "src", "probe.ts")),
    )

    expect(workspace).toBe(realpathSync(project))
  })

  it("#given a marker directly in the temp root #when inferring workspace #then uses the file's own directory (#16434)", () => {
    const root = tempRoot("lsp-outcwd-temp-root-")
    const temp = tempRoot("lsp-outcwd-temp-")
    writeFileSync(join(temp, "package.json"), "{}\n")
    const scratch = join(temp, "scratch")
    mkdirSync(scratch)
    for (const key of ["TMPDIR", "TEMP", "TMP"]) process.env[key] = temp

    const workspace = runWithRequestContext(createStandaloneMcpRequestContext({ cwd: root }), () =>
      findWorkspaceRoot(join(scratch, "probe.ts")),
    )

    expect(workspace).toBe(realpathSync(scratch))
  })

  it("#given Windows names home in another case #when inferring workspace #then home is still not the workspace (#16434)", () => {
    const root = tempRoot("lsp-outcwd-case-root-")
    const home = tempRoot("lsp-outcwd-case-")
    writeFileSync(join(home, "package.json"), "{}\n")
    const scratch = join(home, "scratch")
    mkdirSync(scratch)
    process.env["USERPROFILE"] = realpathSync(home).toUpperCase()
    Object.defineProperty(process, "platform", { value: "win32" })

    const workspace = runWithRequestContext(createStandaloneMcpRequestContext({ cwd: root }), () =>
      findWorkspaceRoot(join(scratch, "probe.ts")),
    )

    expect(workspace).toBe(realpathSync(scratch))
  })

  it("#given a volume root #when checked as a workspace #then it is a shared root, unlike a directory on it (#16434)", () => {
    const directory = realpathSync(tempRoot("lsp-outcwd-volume-"))

    expect(isSharedRoot(parse(directory).root)).toBe(true)
    expect(isSharedRoot(directory)).toBe(false)
  })

  it("#given an outside file #when resolving a mutating path #then still rejects to keep writes confined", () => {
    const root = tempRoot("lsp-outcwd-write-root-")
    const outside = tempRoot("lsp-outcwd-write-outside-")
    const outsideFile = join(outside, "probe.ts")
    writeFileSync(outsideFile, "export const value = 1;\n")

    expect(() =>
      runWithRequestContext(createStandaloneMcpRequestContext({ cwd: root }), () =>
        resolvePathInsideContext(outsideFile),
      ),
    ).toThrow(LspInvalidPathError)
  })
})
