import { afterEach, describe, expect, test } from "bun:test"
import {
  chmodSync,
  lstatSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { dirname, join } from "node:path"
import { pathToFileURL } from "node:url"
import { ensureBunBinShim } from "../bin/lib/bun-bin-shim.js"
import {
  capture,
  createFixture,
  fixtureEnv,
  launchEntry,
  launchShim,
  NODE,
  POSIX_ONLY,
  removeFixtureRoots,
  SOURCE_ROOT,
} from "./bun-bin-shim.fixture"

afterEach(removeFixtureRoots)

const afterShebang = (source: string): string => source.slice(source.indexOf("\n") + 1)
const leftoverTemps = (path: string): string[] => readdirSync(dirname(path)).filter((name) => name.endsWith(".tmp"))

/**
 * The installed entry rewrites itself so `omo` starts without node on PATH (#15865). Each test owns one
 * condition of that rewrite on a real npm-layout install: first line only and idempotent, atomic with
 * the mode kept, only this user's regular file inside the package, non-fatal, and safe under racing launches.
 */
describe.skipIf(POSIX_ONLY)("installed entry self-rewrite (#15865)", () => {
  test("#given a shipped entry #then only its shebang line changes, and a prepared entry is never written again", () => {
    const fixture = createFixture("rewrite-once", "npm-global")
    const shipped = readFileSync(fixture.launcher, "utf8")
    const env = fixtureEnv(fixture)

    expect(ensureBunBinShim({ scriptPath: fixture.launcher, env }).action).toBe("prepared-entry")
    expect(readFileSync(fixture.launcher, "utf8")).toBe(`#!/bin/sh\n${afterShebang(shipped)}`)

    const prepared = statSync(fixture.launcher)
    expect(ensureBunBinShim({ scriptPath: fixture.launcher, env }).action).toBe("current-entry")
    const again = statSync(fixture.launcher)
    expect(again.ino).toBe(prepared.ino)
    expect(again.mtimeMs).toBe(prepared.mtimeMs)
  })

  test("#given a non-default mode #then the swap is one same-directory rename that keeps the mode", () => {
    const fixture = createFixture("rewrite-mode", "npm-global")
    chmodSync(fixture.launcher, 0o750)
    const renames: Array<{ from: string; to: string }> = []
    const result = ensureBunBinShim({
      scriptPath: fixture.launcher,
      env: fixtureEnv(fixture),
      rename: (from: string, to: string) => {
        renames.push({ from, to })
        renameSync(from, to)
      },
    })

    expect(result.action).toBe("prepared-entry")
    expect(renames.map((rename) => dirname(rename.from))).toEqual([dirname(fixture.launcher)])
    expect(renames.map((rename) => rename.to)).toEqual([fixture.launcher])
    expect(statSync(fixture.launcher).mode & 0o7777).toBe(0o750)
    expect(leftoverTemps(fixture.launcher)).toEqual([])
  })

  test("#given an entry symlinked out of its package #then neither the link nor its target is written", () => {
    const fixture = createFixture("rewrite-link", "npm-global")
    const shipped = readFileSync(fixture.launcher, "utf8")
    const outside = join(fixture.root, "outside-omo.js")
    writeFileSync(outside, shipped, { mode: 0o755 })
    rmSync(fixture.launcher)
    symlinkSync(outside, fixture.launcher)

    expect(ensureBunBinShim({ scriptPath: fixture.launcher, env: fixtureEnv(fixture) }).action).toBe("skipped-install")
    expect(lstatSync(fixture.launcher).isSymbolicLink()).toBe(true)
    expect(readFileSync(outside, "utf8")).toBe(shipped)
  })

  test("#given an entry owned by another user #then it stays as shipped", () => {
    const fixture = createFixture("rewrite-owner", "npm-global")
    const shipped = readFileSync(fixture.launcher, "utf8")
    const otherUid = (process.getuid?.() ?? 0) + 1

    const result = ensureBunBinShim({ scriptPath: fixture.launcher, env: fixtureEnv(fixture), uid: otherUid })
    expect(result.action).toBe("skipped-owner")
    expect(readFileSync(fixture.launcher, "utf8")).toBe(shipped)
  })

  test("#given a source checkout #then its tracked entry is never rewritten", () => {
    const sourceEntry = join(SOURCE_ROOT, "bin", "omo.js")
    const shipped = readFileSync(sourceEntry, "utf8")
    expect(ensureBunBinShim({ scriptPath: sourceEntry }).action).toBe("skipped-install")
    expect(readFileSync(sourceEntry, "utf8")).toBe(shipped)
  })

  // root ignores directory modes, so the write that must fail would succeed.
  test.skipIf(process.getuid?.() === 0)(
    "#given an entry directory it cannot write #then the launch runs and says why in one line",
    () => {
      const fixture = createFixture("rewrite-readonly", "npm-global")
      const binDir = dirname(fixture.launcher)
      chmodSync(binDir, 0o555)
      try {
        const result = launchEntry(fixture, ["say", "hi"], { OMO_RUNTIME: "node" })
        expect(result.status).toBe(0)
        expect(capture(fixture).argv).toContain("hi")
        const reported = result.stderr.split("\n").filter((line) => line.startsWith("omo: could not prepare"))
        expect(reported).toHaveLength(1)
        expect(readFileSync(fixture.launcher, "utf8").startsWith("#!/usr/bin/env node\n")).toBe(true)
      } finally {
        chmodSync(binDir, 0o755)
      }
    },
  )

  test("#given racing launches #then the entry ends as one valid executable file with one shebang", async () => {
    const fixture = createFixture("rewrite-race", "npm-global")
    // Checkout modes vary with umask; this assertion covers the rewrite, not the source checkout.
    chmodSync(fixture.launcher, 0o755)
    const shipped = readFileSync(fixture.launcher, "utf8")
    const moduleUrl = pathToFileURL(join(SOURCE_ROOT, "bin", "lib", "bun-bin-shim.js")).href
    const script = `import(${JSON.stringify(moduleUrl)}).then((m) => process.stdout.write(m.ensureBunBinShim({ scriptPath: ${JSON.stringify(fixture.launcher)} }).action))`
    const racers = Array.from({ length: 8 }, () =>
      Bun.spawn([NODE ?? process.execPath, "-e", script], { env: fixtureEnv(fixture), stdout: "pipe", stderr: "pipe" }),
    )
    const results = await Promise.all(
      racers.map(async (racer) => ({
        code: await racer.exited,
        action: await new Response(racer.stdout).text(),
        stderr: await new Response(racer.stderr).text(),
      })),
    )

    expect(results.map((result) => result.code)).toEqual(Array(8).fill(0))
    expect(results.map((result) => result.stderr)).toEqual(Array(8).fill(""))
    expect(results.every((result) => ["prepared-entry", "current-entry"].includes(result.action))).toBe(true)
    const final = readFileSync(fixture.launcher, "utf8")
    expect(final).toBe(`#!/bin/sh\n${afterShebang(shipped)}`)
    expect(final.split("\n").filter((line) => line.startsWith("#!"))).toHaveLength(1)
    expect(statSync(fixture.launcher).mode & 0o111).toBe(0o111)
    expect(leftoverTemps(fixture.launcher)).toEqual([])
    // The prepared entry still launches through its bin link: sh starts the fixture's bun.
    expect(launchShim(fixture, ["--version"]).status).toBe(42)
  })
})
