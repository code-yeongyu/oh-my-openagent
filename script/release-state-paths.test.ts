/// <reference types="bun-types" />

// Release contract: the release stamp reads one path list (release-state-paths.mjs) and refuses to commit outside it.

import { afterAll, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { load } from "js-yaml"
import { SDK_RUNTIME_FILES } from "../packages/omo-senpi/plugin/scripts/runtime-files.mjs"
import { isRegenerableDevArtifact, RELEASE_SCHEMA_FILES, wrapperPinRefusals } from "./release-state-paths.mjs"

const checker = fileURLToPath(new URL("./release-state-paths.mjs", import.meta.url))
const root = mkdtempSync(join(tmpdir(), "release-state-paths-"))
afterAll(() => rmSync(root, { recursive: true, force: true }))

function check(paths: readonly string[], legacyBase?: string, cwd?: string) {
  return spawnSync("node", [checker, "--check", ...(legacyBase ? [legacyBase] : [])], {
    cwd,
    encoding: "utf8",
    input: `${paths.join("\0")}\0`,
  })
}

describe("#given a stamp that also renames a file whose name is not valid UTF-8", () => {
  // Both names decode to the same text, and the file's content does not change, so only git's bytes tell them apart.
  test("#then the proof refuses it although old and new name read alike", () => {
    const repo = mkdtempSync(join(root, "names-"))
    const git = (args: string[], input?: Uint8Array | string) => {
      const run = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], {
        cwd: repo,
        input,
      })
      expect(run.status, String(run.stderr)).toBe(0)
      return run.stdout.toString().trim()
    }
    git(["init", "-q"])
    const manifest = (version: string) => git(["hash-object", "-w", "--stdin"], `{"version":"${version}"}\n`)
    const note = git(["hash-object", "-w", "--stdin"], "same text\n")
    const commit = (version: string, lastByte: number, parents: string[]) => {
      const native = git(["mktree"], `100644 blob ${manifest(version)}\tpackage.json\n`)
      const packages = git(["mktree"], `040000 tree ${native}\tomo-native\n`)
      const entries = [
        Buffer.from(`100644 blob ${note}\ta`),
        Buffer.from([lastByte, 0]),
        Buffer.from(`100644 blob ${manifest(version)}\tpackage.json`),
        Buffer.from([0]),
        Buffer.from(`040000 tree ${packages}\tpackages`),
        Buffer.from([0]),
      ]
      const tree = git(["mktree", "-z"], Buffer.concat(entries))
      return git(["commit-tree", tree, ...parents.flatMap((parent) => ["-p", parent]), "-m", version])
    }
    const pin = commit("1.0.0", 0xfe, [])
    const proof = (stamp: string) =>
      spawnSync("node", [checker, "--check-stamp", pin, stamp], { cwd: repo, encoding: "utf8" })

    expect(proof(commit("1.0.1", 0xfe, [pin])).status).toBe(0)
    const renamed = proof(commit("1.0.1", 0xfd, [pin]))
    expect(renamed.status).toBe(1)
    expect(renamed.stderr.match(/outside RELEASE_STATE_PATHS/g)).toHaveLength(2)
  })
})

describe("#given the release stamp's path check", () => {
  test("#then a stamp of manifests, changelog and Native generated bundles passes", () => {
    const run = check([
      "CHANGELOG.md",
      "packages/oh-my-opencode-linux-x64/package.json",
      "packages/oh-my-openagent-wrapper/package.json",
      "packages/omo-native/bin/lib/service-auth.generated.js",
    ])
    expect(run.status).toBe(0)
  })

  test("#then a stamp that also changes source fails and names that path", () => {
    const run = check(["package.json", "packages/omo-native/sync-status-cli.ts"])
    expect(run.status).toBe(1)
    expect(run.stderr).toContain("packages/omo-native/sync-status-cli.ts")
  })

  test.each([
    "packages/omo-senpi/bundle-inputs.json",
    "packages/omo-senpi/plugin/daemon-launch-spec.json",
    "packages/omo-senpi/plugin/extensions/omo.js",
    "packages/omo-senpi/plugin/runtime/omo-sdk/account.js",
    "packages/omo-senpi/plugin/runtime/omo-sdk/chunk-1m5d8ve9-ST04AJBD7SK_LJh5.js",
    "packages/omo-senpi/plugin/runtime/rollback-migrate.js",
    "packages/omo-senpi/plugin/scripts/install.mjs",
    "packages/omo-codex/scripts/install-dist/install-local.mjs",
  ])("#then regenerable artifact %s is outside the stamp", (path) => {
    expect(isRegenerableDevArtifact(path)).toBe(true)
    expect(check(["package.json", path]).status).toBe(1)
  })

  test.each([
    ["hand-written launcher code beside the generated auth bundle", "packages/omo-native/bin/lib/launcher.js"],
    ["a plugin file the bundle check does not rebuild", "packages/omo-senpi/plugin/extensions/dream-persona.md"],
    ["a runtime bundle the bundle check does not compare", "packages/omo-senpi/plugin/runtime/dag/sdk.js"],
  ])("#then %s is outside the stamp", (_name, path) => {
    expect(check(["package.json", path]).status).toBe(1)
  })

  // The runtime-file inventory is still built for packages, but those paths are no longer release-state Git changes.
  test("#then every SDK runtime file is excluded from release-state changes", () => {
    const outputs = SDK_RUNTIME_FILES.map((row) => `packages/omo-senpi/plugin/${row.output}`)
    expect(outputs.length).toBeGreaterThan(0)
    expect(outputs.filter((path) => !isRegenerableDevArtifact(path))).toEqual([])
    expect(outputs.filter((path) => check(["package.json", path]).status !== 1)).toEqual([])
  })

  test("#then a file beside the SDK runtime files that is no row of the table is outside the stamp", () => {
    const run = check(["package.json", "packages/omo-senpi/plugin/runtime/omo-sdk/stray.js"])
    expect(run.status).toBe(1)
    expect(run.stderr).toContain("packages/omo-senpi/plugin/runtime/omo-sdk/stray.js")
  })

  // #13256: the published schema is a release output, not a normal dev change.
  test("#then the release-written config schemas are inside the stamp", () => {
    expect(RELEASE_SCHEMA_FILES).toEqual(["assets/omo.schema.json", "assets/oh-my-opencode.schema.json"])
    expect(check(["package.json", ...RELEASE_SCHEMA_FILES]).status).toBe(0)
    const selected = spawnSync("node", [checker, "--select-regenerated"], {
      encoding: "utf8",
      input: `CHANGELOG.md\0${RELEASE_SCHEMA_FILES.join("\0")}\0assets/help/acp.schema.json\0`,
    })
    expect(selected.stdout.split("\0").filter(Boolean)).toEqual([...RELEASE_SCHEMA_FILES])
  })

  test("#then the stamp procedure regenerates the release-written schemas into assets and stages exactly them", () => {
    const procedure = readFileSync(new URL("../.github/scripts/release-state-stamp.sh", import.meta.url), "utf8")
      .split("\n")
      .map((line) => line.trim())
    const generate = procedure.indexOf("bun script/build-schema.ts assets")
    const stage = procedure.findIndex((line) => line.startsWith("git add assets/"))
    expect(generate).toBeGreaterThan(-1)
    expect(stage).toBeGreaterThan(generate)
    expect(procedure[stage]?.split(" ").slice(2)).toEqual([...RELEASE_SCHEMA_FILES])
  })

  // Release contract: the stamp procedure is the one write path to the committed schemas (no auto-commit job).
  test("#then no workflow or CI script but the stamp procedure stages a release-written schema", () => {
    const github = fileURLToPath(new URL("../.github/", import.meta.url))
    const writers = ["workflows", "scripts"]
      .flatMap((dir) => readdirSync(join(github, dir)).map((name) => `${dir}/${name}`))
      .filter((path) =>
        readFileSync(join(github, path), "utf8")
          .split("\n")
          .some((line) => /\bgit add\b/.test(line) && RELEASE_SCHEMA_FILES.some((file) => line.includes(file))),
      )
    expect(writers).toEqual(["scripts/release-state-stamp.sh"])
  })

  test("#then prepare-release-state pipes its staged stamp through the check before committing", () => {
    const workflow = load(readFileSync(new URL("../.github/workflows/publish.yml", import.meta.url), "utf8")) as {
      jobs: { "generate-release-state": { steps: { id?: string; run?: string }[] } }
    }
    const run = workflow.jobs["generate-release-state"].steps.find((step) => step.id === "prepare")?.run ?? ""
    const checkAt = run.indexOf(
      'node "$path_tools/release-state-paths.mjs" --check "$RELEASE_STATE_BASE_SHA"',
    )
    expect(checkAt).toBeGreaterThan(-1)
    expect(checkAt).toBeLessThan(run.indexOf('git commit -m "release: v${VERSION}"'))
  })
})

describe("#given the stamped oh-my-openagent wrapper", () => {
  test.each([
    ["version and pin at the release", { version: "1.0.1", dependencies: { "oh-my-opencode": "1.0.1" } }, 0],
    ["a pin left at the previous release", { version: "1.0.1", dependencies: { "oh-my-opencode": "1.0.0" } }, 1],
    ["a range instead of an exact pin", { version: "1.0.1", dependencies: { "oh-my-opencode": "^1.0.1" } }, 1],
    ["an unstamped version", { version: "1.0.0", dependencies: { "oh-my-opencode": "1.0.1" } }, 1],
  ])("#when it has %s #then the version check reports %i refusal(s)", (_name, manifest, count) => {
    expect(wrapperPinRefusals(manifest, "1.0.1")).toHaveLength(count)
  })
})

// A real git history: base at 1.0.0, then one candidate commit per case. --check-stamp reads it with git, as CI does.
describe("#given the release stamp's content check", () => {
  const repo = join(root, "stamp-repo")
  const git = (...args: string[]) => {
    const run = spawnSync("git", args, {
      cwd: repo,
      encoding: "utf8",
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" },
    })
    if (run.status !== 0) throw new Error(`git ${args.join(" ")}: ${run.stderr}`)
    return run.stdout.trim()
  }
  const write = (path: string, body: string) => {
    mkdirSync(join(repo, path, ".."), { recursive: true })
    writeFileSync(join(repo, path), body)
  }
  const hooks = (version: string, windows: string) =>
    JSON.stringify({ command: `omo ${version}`, commandWindows: windows }, null, 2)
  const sdk = "packages/omo-senpi/plugin/runtime/omo-sdk"
  const oldChunk = `${sdk}/chunk-1m5d8ve9-3NvCUogQizbyGE8Z.js`
  const newChunk = `${sdk}/chunk-1m5d8ve9-ST04AJBD7SK_LJh5.js`
  const bundleInputs = "packages/omo-senpi/bundle-inputs.json"
  mkdirSync(repo, { recursive: true })
  git("init", "-q")
  git("config", "user.email", "t@example.invalid")
  git("config", "user.name", "t")
  write("package.json", '{ "version": "1.0.0" }\n')
  write("packages/omo-native/package.json", '{ "version": "1.0.0-0" }\n')
  write("packages/omo-codex/plugin/hooks/hooks.json", hooks("1.0.0", "cmd /c omo"))
  write("packages/omo-senpi/plugin/extensions/legacy.js", "version 1.0.0\n")
  write(`${sdk}/stamp.json`, '{"chunks":["chunk-1m5d8ve9-3NvCUogQizbyGE8Z.js"]}\n')
  write(oldChunk, "old chunk\n")
  write(`${sdk}/stray.js`, "tracked but not generated\n")
  write(bundleInputs, `${oldChunk}\n`)
  write("src/a.ts", "export {}\n")
  git("add", "-A")
  git("commit", "-qm", "base")
  const base = git("rev-parse", "HEAD")
  function candidate(change: () => void): string {
    git("checkout", "-q", "--detach", base)
    write("package.json", '{ "version": "1.0.1" }\n')
    write("packages/omo-native/package.json", '{ "version": "1.0.1-0" }\n')
    write("CHANGELOG.md", "## 1.0.1\n")
    change()
    git("add", "-A")
    git("commit", "-qm", "candidate")
    return git("rev-parse", "HEAD")
  }
  const checkStamp = (head: string) =>
    spawnSync("node", [checker, "--check-stamp", base, head], { cwd: repo, encoding: "utf8" })

  test("#then a version-only edit of a stamped file, a changelog and the manifests pass", () => {
    const head = candidate(() => write("packages/omo-codex/plugin/hooks/hooks.json", hooks("1.0.1", "cmd /c omo")))
    expect(checkStamp(head).status).toBe(0)
  })

  test("#then a pre-policy pin can refresh only artifacts it already tracked", () => {
    const output = "packages/omo-senpi/plugin/extensions/legacy.js"
    const head = candidate(() => write(output, "version 1.0.1\n"))
    expect(checkStamp(head).status).toBe(0)
    expect(check([output], base, repo).status).toBe(0)
    const added = "packages/omo-senpi/plugin/extensions/new.js"
    const addedHead = candidate(() => write(added, "new output\n"))
    expect(check([added], base, repo).status).toBe(1)
    expect(checkStamp(addedHead).status).toBe(1)
  })

  test("#then a legacy SDK stamp can rotate chunks and refresh its trace but cannot modify an unrelated tracked SDK file", () => {
    const head = candidate(() => {
      git("rm", oldChunk)
      write(newChunk, "new chunk\n")
      write(`${sdk}/stamp.json`, '{"chunks":["chunk-1m5d8ve9-ST04AJBD7SK_LJh5.js"]}\n')
      write(bundleInputs, `${newChunk}\n`)
    })
    expect(check([oldChunk, newChunk, bundleInputs], base, repo).status).toBe(0)
    const verified = checkStamp(head)
    expect(verified.status, verified.stderr).toBe(0)
    const stray = `${sdk}/stray.js`
    const forged = checkStamp(candidate(() => write(stray, "opaque modification\n")))
    expect(forged.stderr).toContain(`${stray}: outside RELEASE_STATE_PATHS`)
    for (const name of ["chunk-abc123xy.js", "chunk-abc123xy-short.js", "chunk-ABC-l-FDoaehH2sk7VzD.js"])
      expect(check([`${sdk}/${name}`], base, repo).status).toBe(1)
  })

  test("#then a migrated pin does not regain the legacy allowance even if a tracked artifact remains", () => {
    git("checkout", "-q", "--detach", base)
    write("script/regenerable-dev-artifacts.mjs", "export {}\n")
    git("add", "-A")
    git("commit", "-qm", "migrated pin")
    expect(check([oldChunk, bundleInputs], "HEAD", repo).status).toBe(1)
  })

  test("a stable pin stamps root and native beta versions independently, including the lockfile", () => {
    const lock = (rootVersion: string, nativeVersion: string) =>
      `{"workspaces":{"":{"version":"${rootVersion}"},"packages/omo-native":{"name":"omo-ai","version":"${nativeVersion}"}}}`
    git("checkout", "-q", "--detach", base)
    write("packages/omo-native/package.json", '{ "version": "1.0.0" }\n')
    write("bun.lock", lock("1.0.0", "1.0.0"))
    git("add", "-A")
    git("commit", "-qm", "stable pin")
    const pin = git("rev-parse", "HEAD")
    write("package.json", '{ "version": "1.0.1-beta.1" }\n')
    write("packages/omo-native/package.json", '{ "version": "1.0.1-0.beta.1" }\n')
    write("bun.lock", lock("1.0.1-beta.1", "1.0.1-0.beta.1"))
    git("add", "-A")
    git("commit", "-qm", "beta stamp")
    const run = spawnSync("node", [checker, "--check-stamp", pin, "HEAD"], { cwd: repo, encoding: "utf8" })
    expect(run.status, run.stderr).toBe(0)
  })

  // bun.lock in bun's layout: the root workspace pins its own platform packages, and a lock refreshed after the previous
  // release was on npm also holds their resolved entries at that version.
  const platformLock = (version: string, resolved: string[], other = true) =>
    [
      "{",
      `  "workspaces": { "": { "version": "${version}", "optionalDependencies": { "oh-my-opencode-linux-x64": "${version}", "oh-my-opencode-darwin-arm64": "${version}" } } },`,
      '  "packages": {',
      ...resolved.map((entry) => `    "${entry.split("@")[0]}": ["${entry}", "", { "os": "linux" }, "sha512-x"],\n`),
      ...(other ? ['    "zod": ["zod@4.0.0", "", {}, "sha512-y"],', ""] : []),
      "  }",
      "}",
      "",
    ].join("\n")
  const ownAtPrevious = ["oh-my-opencode-linux-x64@1.0.0", "oh-my-opencode-darwin-arm64@1.0.0"]

  test("#given a lock holding the previous release's own platform entries #then a stamp that drops exactly those passes", () => {
    git("checkout", "-q", "--detach", base)
    write("bun.lock", platformLock("1.0.0", ownAtPrevious))
    git("add", "-A")
    git("commit", "-qm", "lock refreshed after 1.0.0 was published")
    const pin = git("rev-parse", "HEAD")
    write("package.json", '{ "version": "1.0.1" }\n')
    write("packages/omo-native/package.json", '{ "version": "1.0.1-0" }\n')
    write("bun.lock", platformLock("1.0.1", []))
    git("add", "-A")
    git("commit", "-qm", "stamp")
    const run = spawnSync("node", [checker, "--check-stamp", pin, "HEAD"], { cwd: repo, encoding: "utf8" })
    expect(run.status, run.stderr).toBe(0)
  })

  test.each([
    ["another package's entry", platformLock("1.0.1", [], false)],
    ["an own platform entry at another version", platformLock("1.0.1", [])],
  ])("#given a lock with the own platform entries #then a stamp that also drops %s is refused", (_name, stamped) => {
    git("checkout", "-q", "--detach", base)
    const resolved =
      _name === "an own platform entry at another version"
        ? ["oh-my-opencode-linux-x64@1.0.0", "oh-my-opencode-darwin-arm64@0.9.9"]
        : ownAtPrevious
    write("bun.lock", platformLock("1.0.0", resolved))
    git("add", "-A")
    git("commit", "-qm", "lock with platform entries")
    const pin = git("rev-parse", "HEAD")
    write("package.json", '{ "version": "1.0.1" }\n')
    write("packages/omo-native/package.json", '{ "version": "1.0.1-0" }\n')
    write("bun.lock", stamped)
    git("add", "-A")
    git("commit", "-qm", "stamp")
    const run = spawnSync("node", [checker, "--check-stamp", pin, "HEAD"], { cwd: repo, encoding: "utf8" })
    expect(run.status).toBe(1)
    expect(run.stderr).toContain("bun.lock: changes more than the version")
  })

  test("#given the stamp procedure's lock helper #then it writes exactly the lock --check-stamp accepts", () => {
    const run = spawnSync("node", [checker, "--stamp-lock", "1.0.0", "1.0.1", "1.0.0-0", "1.0.1-0"], {
      input: platformLock("1.0.0", ownAtPrevious),
      encoding: "utf8",
    })
    expect(run.status, run.stderr).toBe(0)
    expect(run.stdout).toBe(platformLock("1.0.1", []))
  })

  test.each([
    [
      "a stamped hooks file whose Windows launch line also changes",
      () => write("packages/omo-codex/plugin/hooks/hooks.json", hooks("1.0.1", "powershell omo")),
      "hooks.json: changes more than the version",
    ],
    [
      "a source file renamed into a listed path",
      () => {
        mkdirSync(join(repo, "changes"), { recursive: true })
        git("mv", "src/a.ts", "changes/a.md")
      },
      "src/a.ts: outside",
    ],
    [
      "a new file at a stamped path",
      () => write("packages/omo-codex/plugin/hooks/extra.json", "{}"),
      "extra.json: added",
    ],
  ])("#then %s is refused and named", (_name, change, reason) => {
    const run = checkStamp(candidate(change))
    expect(run.status).toBe(1)
    expect(run.stderr).toContain(reason)
  })
})
