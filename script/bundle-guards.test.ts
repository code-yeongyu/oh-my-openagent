import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import { deriveBundleGuards, failingTests, withScratchHome } from "./bundle-guards"

const cli = fileURLToPath(new URL("./bundle-guards.ts", import.meta.url))
const bundlePath = "packages/omo-senpi/plugin/extensions/omo.js"
const sourcePath = "packages/omo-senpi/src/marker.ts"

const bundleCarriesSourceMarkerGuard = `import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"

test("the shipped bundle carries the source marker", () => {
  const marker = readFileSync("${sourcePath}", "utf8").trim()
  expect(readFileSync("${bundlePath}", "utf8")).toContain(marker)
})
`

const fixtures: string[] = []

afterEach(() => {
  for (const dir of fixtures.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function git(cwd: string, ...args: string[]): string {
  const result = Bun.spawnSync(["git", "-c", "core.hooksPath=/dev/null", ...args], { cwd, stderr: "pipe" })
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`)
  return result.stdout.toString().trim()
}

function writeFiles(root: string, files: Record<string, string>): void {
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), body)
  }
}

function commit(root: string, files: Record<string, string>, message: string): string {
  writeFiles(root, files)
  git(root, "add", "-A")
  git(root, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", message)
  return git(root, "rev-parse", "HEAD")
}

function fixtureRepo(
  extra: Record<string, string> = {},
  { includeInputs = true }: { readonly includeInputs?: boolean } = {},
): { root: string; base: string } {
  const root = mkdtempSync(join(tmpdir(), "bundle-guards-"))
  fixtures.push(root)
  git(root, "init", "-q", "-b", "dev")
  const base = commit(
    root,
    {
      ...(includeInputs
        ? {
            "packages/omo-senpi/bundle-inputs.json": JSON.stringify({
              version: 1,
              files: [sourcePath],
              directories: [],
            }),
          }
        : {}),
      [sourcePath]: "marker-1\n",
      [bundlePath]: "// bundle\nconst marker = 'marker-1'\n",
      "script/omo-bundle-fresh.test.ts": bundleCarriesSourceMarkerGuard,
      "docs/readme.md": "docs\n",
      ...extra,
    },
    "base",
  )
  return { root, base }
}

function runGate(
  root: string,
  base: string,
  env: Record<string, string | undefined> = process.env,
  head = "HEAD",
): { exitCode: number | null; output: string } {
  const result = Bun.spawnSync([process.execPath, cli, "--base", base, "--head", head], {
    cwd: root,
    env,
    stdout: "pipe",
    stderr: "pipe",
  })
  return { exitCode: result.exitCode, output: `${result.stdout.toString()}${result.stderr.toString()}` }
}

describe("bundle guard push gate (#15072)", () => {
  test("#given a push that regenerates the bundle and breaks a guard that reads it #when the gate runs #then it refuses and names the failing test", () => {
    // given
    const { root, base } = fixtureRepo()
    commit(root, { [bundlePath]: "// regenerated without the marker\n" }, "regenerate")

    // when
    const { exitCode, output } = runGate(root, base)

    // then
    expect(exitCode).toBe(1)
    expect(output).toContain("BUNDLE_GUARDS_FAILED")
    expect(output).toContain("script/omo-bundle-fresh.test.ts")
    expect(output).toContain("the shipped bundle carries the source marker")
  })

  test("#given a push that changes a bundle input without regenerating #when the gate runs #then the guard that reads the bundle refuses it", () => {
    // given
    const { root, base } = fixtureRepo()
    commit(root, { [sourcePath]: "marker-2\n" }, "change a bundled source")

    // when
    const { exitCode, output } = runGate(root, base)

    // then
    expect(exitCode).toBe(1)
    expect(output).toContain("BUNDLE_GUARDS_FAILED")
    expect(output).toContain("script/omo-bundle-fresh.test.ts")
  })

  test("#given no Git impact manifest #when a source-only push runs #then the bundle guard still runs conservatively", () => {
    // given
    const { root, base } = fixtureRepo({}, { includeInputs: false })
    git(root, "rm", "-q", bundlePath)
    commit(root, { ".gitignore": `/${bundlePath}\n` }, "keep generated output outside Git")
    commit(root, { [sourcePath]: "marker-2\n" }, "change a bundled source")
    writeFiles(root, { [bundlePath]: "const marker = 'marker-1'\n" })

    // when
    const { exitCode, output } = runGate(root, base)

    // then
    expect(exitCode).toBe(1)
    expect(output).toContain("BUNDLE_GUARDS_FAILED")
    expect(output).toContain("script/omo-bundle-fresh.test.ts")
  })

  test("#given an unsupported Git impact manifest version #then it cannot suppress guards for a source-only push", () => {
    const { root, base } = fixtureRepo({
      "packages/omo-senpi/bundle-inputs.json": JSON.stringify({
        version: 2,
        files: ["docs/readme.md"],
        directories: [],
      }),
    })
    commit(root, { [sourcePath]: "marker-2\n" }, "change a bundled source")

    const { exitCode, output } = runGate(root, base)

    expect(exitCode).toBe(1)
    expect(output).toContain("BUNDLE_GUARDS_FAILED")
  })

  test("#given a directory in the Git impact manifest #when a nested source changes #then the bundle guard runs", () => {
    // given
    const { root } = fixtureRepo({
      "packages/omo-senpi/bundle-inputs.json": JSON.stringify({
        version: 1,
        files: [],
        directories: ["packages/omo-senpi/src"],
      }),
    })
    const base = git(root, "rev-parse", "HEAD")
    commit(root, { [sourcePath]: "marker-2\n" }, "change a source in a traced directory")

    // when
    const { exitCode, output } = runGate(root, base)

    // then
    expect(exitCode).toBe(1)
    expect(output).toContain("BUNDLE_GUARDS_FAILED")
    expect(output).toContain("script/omo-bundle-fresh.test.ts")
  })

  test("#given a bundle push that keeps every guard green #when the gate runs #then it passes", () => {
    // given
    const { root, base } = fixtureRepo()
    commit(root, { [sourcePath]: "marker-2\n", [bundlePath]: "const marker = 'marker-2'\n" }, "change and regenerate")

    // when
    const { exitCode, output } = runGate(root, base)

    // then
    expect(exitCode).toBe(0)
    expect(output).toContain("BUNDLE_GUARDS_OK")
  })

  test("#given a push that touches neither a bundle input nor a generated path #when the gate runs #then it does not run the guards", () => {
    // given
    const { root, base } = fixtureRepo()
    commit(root, { [bundlePath]: "// already stale\n" }, "stale bundle on the base")
    const staleBase = git(root, "rev-parse", "HEAD")
    commit(root, { "docs/readme.md": "more docs\n" }, "docs only")

    // when
    const { exitCode, output } = runGate(root, staleBase)

    // then
    expect(exitCode).toBe(0)
    expect(output).toContain("BUNDLE_GUARDS_NOT_APPLICABLE")
  })

  test("#given a tracked file that differs from the pushed head #when the gate runs #then it refuses instead of testing other bytes", () => {
    // given
    const { root, base } = fixtureRepo()
    commit(root, { [sourcePath]: "marker-2\n", [bundlePath]: "const marker = 'marker-2'\n" }, "change and regenerate")
    writeFiles(root, { [bundlePath]: "// rebuilt by a local install\n" })

    // when
    const { exitCode, output } = runGate(root, base)

    // then
    expect(exitCode).toBe(1)
    expect(output).toContain("BUNDLE_GUARDS_DIRTY_TREE")
    expect(output).toContain(bundlePath)
  })

  test("#given a guard that writes under HOME #when the gate runs it #then the caller's HOME is untouched", () => {
    // given
    const callerHome = mkdtempSync(join(tmpdir(), "bundle-guards-caller-home-"))
    fixtures.push(callerHome)
    const homeWriter = `import { test } from "bun:test"\nimport { writeFileSync } from "node:fs"\nimport { join } from "node:path"\n\ntest("writes a marker under HOME and XDG_CONFIG_HOME", () => {\n  writeFileSync(join(process.env.HOME ?? "", "touched"), "x")\n  writeFileSync(join(process.env.XDG_CONFIG_HOME ?? "", "touched"), "x")\n})\n// reads ${bundlePath}\n`
    const { root, base } = fixtureRepo({ "script/home-writer.test.ts": homeWriter })
    commit(root, { [sourcePath]: "marker-2\n", [bundlePath]: "const marker = 'marker-2'\n" }, "change and regenerate")

    // when
    const { exitCode } = runGate(root, base, { ...process.env, HOME: callerHome, XDG_CONFIG_HOME: callerHome })

    // then
    expect(exitCode).toBe(0)
    expect(existsSync(join(callerHome, "touched"))).toBe(false)
  })

  test("#given a directory that is not a git repository #when the guard set is derived #then it fails naming git, never an empty set", () => {
    // given
    const notARepo = mkdtempSync(join(tmpdir(), "bundle-guards-norepo-"))
    fixtures.push(notARepo)

    // when / then
    expect(() => deriveBundleGuards(notARepo)).toThrow(/git ls-files/)
  })

  test("#given a head ref that does not exist #when the gate runs #then it fails naming the ref (a pin: the diff step already refused it before the git-error fix)", () => {
    // given
    const { root, base } = fixtureRepo()

    // when
    const { exitCode, output } = runGate(root, base, process.env, "no-such-ref")

    // then
    expect(exitCode).toBe(1)
    expect(output).toContain("BUNDLE_GUARDS_ERROR")
    expect(output).toContain("no-such-ref")
  })

  test("#given a bundle push but no script test reads a shipped path #when the gate runs #then it refuses instead of reporting green", () => {
    // given
    const { root, base } = fixtureRepo()
    git(root, "rm", "-q", "script/omo-bundle-fresh.test.ts")
    commit(root, { [bundlePath]: "// regenerated\n" }, "regenerate with no guard left")

    // when
    const { exitCode, output } = runGate(root, base)

    // then
    expect(exitCode).toBe(1)
    expect(output).toContain("BUNDLE_GUARDS_EMPTY")
  })

  test("#given work in the scratch home that throws #when it unwinds #then the scratch home is removed", () => {
    // given
    let seen = ""

    // when
    const unwind = () =>
      withScratchHome((home) => {
        seen = home
        throw new Error("guard run blew up")
      })

    // then
    expect(unwind).toThrow("guard run blew up")
    expect(seen.length).toBeGreaterThan(0)
    expect(existsSync(seen)).toBe(false)
  })

  test("#given a new script test that reads a bundle path #when the set is derived #then it joins without a list edit, and a test that reads none stays out", () => {
    // given
    const { root } = fixtureRepo({
      "script/new-runtime-guard.test.ts": `const path = "packages/omo-senpi/plugin/runtime/thread-sdk/sdk.js"\n`,
      "script/nested/installer-guard.test.ts": `const path = "packages/omo-codex/scripts/install-dist/install-local.mjs"\n`,
      "script/unrelated.test.ts": `const path = "packages/omo-senpi/src/index.ts"\n`,
      "script/fixtures/fake.test.ts": `const path = "packages/omo-senpi/plugin/extensions/omo.js"\n`,
    })

    // when
    const guards = deriveBundleGuards(root)

    // then
    expect(guards).toEqual([
      "script/nested/installer-guard.test.ts",
      "script/new-runtime-guard.test.ts",
      "script/omo-bundle-fresh.test.ts",
    ])
  })

  test.each([
    ["a relative Windows name", "D:\\a\\omo", "script\\omo-bundle-fresh.test.ts"],
    ["an absolute drive-letter name", "D:\\a\\omo", "D:\\a\\omo\\script\\omo-bundle-fresh.test.ts"],
    ["a drive letter in another case", "D:\\a\\omo", "d:\\a\\omo\\script\\omo-bundle-fresh.test.ts"],
    ["an absolute POSIX name", "/srv/omo/", "/srv/omo/script/omo-bundle-fresh.test.ts"],
    ["a dot-relative POSIX name", "/srv/omo", "./script/omo-bundle-fresh.test.ts"],
  ])(
    "#given bun test output naming the file as %s #when failures are named #then the file is the repo-relative POSIX path",
    (_form, root, name) => {
      // given
      const output = [
        `${name}:`,
        "(fail) the shipped bundle carries the source marker [12.30ms]",
        "",
        "1 test failed:",
      ].join("\n")

      // when
      const failures = failingTests(root, output)

      // then
      expect(failures).toEqual(["script/omo-bundle-fresh.test.ts > the shipped bundle carries the source marker"])
    },
  )
})
