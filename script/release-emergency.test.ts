/// <reference types="bun-types" />

import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { execFileSync, spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import {
  admitEmergency,
  buildEmergencySource,
  deltaRefusals,
  type EmergencyPullRequest,
  parsePrs,
} from "./release-emergency.mjs"

// Release contract (#15779): an emergency release ships only a published tag plus PRs dev already merged, built as base
// tag + picks + the dispatch commit's release tooling, and the tagged child refuses any tree that is more than that plus a
// release stamp. The tree tests drive a real temporary git repository.

const SHA_A = "a".repeat(40)
const SHA_B = "b".repeat(40)
const merged = (mergeSha: string, mergedAt: string, base = "dev"): EmergencyPullRequest => ({
  merged: true,
  state: "closed",
  base,
  mergeSha,
  mergedAt,
})

const admissible = (overrides: Partial<Parameters<typeof admitEmergency>[0]> = {}) => ({
  base: "v5.1.89",
  prs: "15700",
  latestPublished: async () => "5.1.89",
  published: async () => true,
  tagCommit: () => SHA_A,
  pullRequest: () => merged(SHA_B, "2026-11-30T09:00:00Z"),
  onDev: () => true,
  ...overrides,
})

describe("admitEmergency", () => {
  test("defaults the base to npm latest and resolves each PR to its merge commit in merge order", async () => {
    const prs: Record<number, EmergencyPullRequest> = {
      1: merged(SHA_A, "2026-11-30T10:00:00Z"),
      2: merged(SHA_B, "2026-11-30T09:00:00Z"),
    }
    const result = await admitEmergency(
      admissible({ base: "", prs: "1,2", pullRequest: (n) => prs[n] ?? merged(SHA_A, "") }),
    )
    expect(result).toEqual({
      base: "v5.1.89",
      baseSha: SHA_A,
      picks: [
        { number: 2, sha: SHA_B },
        { number: 1, sha: SHA_A },
      ],
      refusals: [],
    })
  })

  test("refuses an unpublished base and every PR dev does not have, all at once", async () => {
    const answers: Record<number, EmergencyPullRequest> = {
      1: { merged: false, state: "open", base: "dev", mergeSha: null, mergedAt: null },
      2: merged(SHA_B, "", "master"),
      3: merged(SHA_A, ""),
    }
    const result = await admitEmergency(
      admissible({
        prs: "1,2,3",
        published: async () => false,
        pullRequest: (n) => answers[n] ?? merged(SHA_A, ""),
        onDev: () => false,
      }),
    )
    expect(result.refusals).toEqual([
      "emergency_base_tag v5.1.89 is not published on npm; an emergency release starts from a release users already run",
      "#1 is open, not merged; an emergency release ships only pull requests dev already has",
      "#2 was merged into master, not dev",
      `#3's merge commit ${SHA_A.slice(0, 12)} is not on origin/dev`,
    ])
  })

  test("refuses a malformed PR list and a base that is not a release tag", async () => {
    expect(() => parsePrs("15700,abc")).toThrow("not a number: abc")
    expect((await admitEmergency(admissible({ base: "dev" }))).refusals[0]).toContain("is not a release tag")
  })
})

describe("deltaRefusals: what the tagged child publishes", () => {
  test("admits the picks' own paths, release tooling and release stamp paths, and names anything else", () => {
    const pickPaths = ["packages/omo-native/src/fix.ts"]
    const stampAndTooling = [
      "package.json",
      "CHANGELOG.md",
      ".github/workflows/publish.yml",
      "script/release-emergency.mjs",
    ]
    expect(deltaRefusals({ changed: [...pickPaths, ...stampAndTooling], pickPaths })).toEqual([])
    expect(
      deltaRefusals({
        changed: [...pickPaths, "packages/omo-native/src/unreleased.ts", "script/release-x.test.ts"],
        pickPaths,
      }),
    ).toEqual([
      "the emergency source changes files that no picked PR, release tooling or release stamp explains: packages/omo-native/src/unreleased.ts, script/release-x.test.ts",
    ])
  })
})

// Release contract (#16179): the tagged child reads admit's `base_sha=` and `picks=<pr>=<sha>,...` lines back out of
// GITHUB_OUTPUT with publish.yml's own shell. Values contain `=`, so the read must keep everything after the key.
describe("publish.yml reads admit's outputs back whole", () => {
  test("BASE_SHA and PICKS equal the values admit wrote, every <pr>=<sha> pair included", () => {
    const workflow = readFileSync(new URL("../.github/workflows/publish.yml", import.meta.url), "utf8")
    const reads = [
      ...workflow.matchAll(/(BASE_SHA|PICKS)="\$\((grep '\^(base_sha|picks)=' "\$GITHUB_OUTPUT"[^\n]*)\)" \\/g),
    ]
    expect(reads.map((read) => read[1])).toEqual(["BASE_SHA", "PICKS"])
    const picks = `16161=${SHA_A},16164=${SHA_B}`
    const dir = mkdtempSync(join(tmpdir(), "emergency-output-"))
    try {
      const output = join(dir, "output")
      writeFileSync(output, `base_tag=v5.1.92\nbase_sha=${SHA_A}\npicks=${picks}\n`)
      const read = (command: string) =>
        execFileSync("bash", ["-c", command], {
          encoding: "utf8",
          env: { ...process.env, GITHUB_OUTPUT: output },
        }).trim()
      expect(reads.map((match) => read(match[2] ?? ""))).toEqual([SHA_A, picks])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("buildEmergencySource on a real repository", () => {
  let repo = ""
  const git = (args: string[]) =>
    execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(repo, path)), { recursive: true })
    writeFileSync(join(repo, path), text)
  }
  const commit = (message: string) => {
    git(["add", "-A"])
    git(["commit", "-q", "-m", message])
    return git(["rev-parse", "HEAD"]).trim()
  }
  const mergeBranch = (branch: string, edit: () => void) => {
    git(["checkout", "-q", "-b", branch])
    edit()
    commit(`${branch} work`)
    git(["checkout", "-q", "dev"])
    git(["merge", "-q", "--no-ff", "-m", `Merge ${branch}`, branch])
    return git(["rev-parse", "HEAD"]).trim()
  }
  const bundle = "packages/omo-native/bin/lib/service-auth.generated.js"
  const legacyBundle = "packages/omo-senpi/plugin/extensions/omo.js"
  // A generated file dev added after the base tag: the base has no side of it to keep.
  const laterBundle = "packages/omo-senpi/plugin/runtime/omo-sdk/topics.js"
  // A config schema only the release writes (#13256); a pick from before that rule may still carry it.
  const schema = "assets/omo.schema.json"
  let base = ""
  let fix = ""
  let regenerated = ""
  let clash = ""
  let dispatch = ""

  beforeAll(() => {
    repo = mkdtempSync(join(tmpdir(), "omo-emergency-test-"))
    git(["init", "-q", "-b", "dev"])
    // The fixture pins its own line endings: a machine default of core.autocrlf=true (the Windows runner's) would check
    // the picked files out as CRLF and every byte comparison below would fail (#15784).
    git(["config", "core.autocrlf", "false"])
    git(["config", "user.email", "t@example.invalid"])
    git(["config", "user.name", "t"])
    write("src/app.ts", "v1\n")
    write(bundle, "bundle 5.1.89\n")
    write(legacyBundle, "legacy bundle 5.1.89\n")
    write(schema, "schema 5.1.89\n")
    write("bun.lock", "lock 5.1.89\n")
    write("script/release-old.ts", "retired tooling\n")
    write(".github/workflows/publish.yml", "old\n")
    base = commit("release: v5.1.89")
    git(["tag", "v5.1.89"])
    write("src/unrelated.ts", "not shipped\n")
    write(bundle, "bundle dev\n")
    write(laterBundle, "bundle dev\n")
    write(schema, "schema dev\n")
    write("bun.lock", "lock dev\n")
    commit("dev moves on")
    fix = mergeBranch("fix", () => write("src/fix.ts", "fixed\n"))
    regenerated = mergeBranch("pin", () => {
      write(bundle, "bundle dev pinned\n")
      write(legacyBundle, "legacy bundle dev pinned\n")
      write(laterBundle, "bundle dev pinned\n")
      write(schema, "schema dev pinned\n")
      write("bun.lock", "lock dev pinned\n")
      write("src/pin.ts", "pinned\n")
    })
    write("src/app.ts", "v2\n")
    commit("dev edits app")
    clash = mergeBranch("clash", () => write("src/app.ts", "v3\n"))
    git(["rm", "-q", "script/release-old.ts"])
    write(".github/workflows/publish.yml", "new\n")
    write("script/release-emergency.mjs", "tooling\n")
    write("script/regenerable-dev-artifacts.mjs", "export {}\n")
    write("script/release-emergency.test.ts", "test\n")
    dispatch = commit("newer release tooling")
  })
  afterAll(() => rmSync(repo, { recursive: true, force: true }))

  test("ships the base, the picks and today's release tooling, and leaves regenerated files to the stamp at the base's bytes", () => {
    const picks = [
      { number: 1, sha: fix },
      { number: 2, sha: regenerated },
    ]
    const source = buildEmergencySource({
      baseSha: base,
      picks,
      dispatchSha: dispatch,
      branch: "hotfix/v5.1.90",
      git,
      log: () => {},
    })
    expect(git(["rev-parse", "HEAD"]).trim()).toBe(source)
    const read = (path: string) => readFileSync(join(repo, path), "utf8")
    expect([
      read("src/fix.ts"),
      read("src/pin.ts"),
      read("src/app.ts"),
      read(bundle),
      read(schema),
      read("bun.lock"),
      read(".github/workflows/publish.yml"),
    ]).toEqual(["fixed\n", "pinned\n", "v1\n", "bundle 5.1.89\n", "schema 5.1.89\n", "lock dev pinned\n", "new\n"])
    expect(read(legacyBundle)).toBe("legacy bundle 5.1.89\n")
    // The historical source keeps its own artifact policy even when the dispatch tree has cut over.
    expect(existsSync(join(repo, "script/regenerable-dev-artifacts.mjs"))).toBe(false)
    // #16211: the stamp is the only writer of a regenerated file, so no pick commit in the delta touches the bundle.
    expect(git(["log", "--format=%H", `${base}..HEAD`, "--", bundle, legacyBundle, laterBundle, schema]).trim()).toBe("")
    expect(existsSync(join(repo, laterBundle))).toBe(false)
    for (const absent of ["src/unrelated.ts", "script/release-old.ts", "script/release-emergency.test.ts"])
      expect(existsSync(join(repo, absent))).toBe(false)
    expect(git(["status", "--porcelain"]).trim()).toBe("")
  })

  test("emergency delta admits legacy outputs only when the selected base predates the policy", () => {
    const checker = fileURLToPath(new URL("./release-emergency.mjs", import.meta.url))
    for (const migrated of [false, true]) {
      git(["checkout", "-q", "--detach", base])
      if (migrated) write("script/regenerable-dev-artifacts.mjs", "export {}\n")
      const basis = migrated ? commit("migrated base") : base
      write(legacyBundle, "stamp bundle\n")
      const stamp = commit("stamp")

      const run = spawnSync("node", [checker, "check-delta"], {
        cwd: repo,
        encoding: "utf8",
        env: { ...process.env, BASE_SHA: basis, HEAD_SHA: stamp, PICKS: `1=${fix}` },
      })

      expect(run.status, `${run.stdout}${run.stderr}`).toBe(migrated ? 1 : 0)
      if (migrated) expect(run.stdout).toContain(legacyBundle)
    }
  })

  test("aborts on a conflict outside regenerated files, names the fallback and leaves no cherry-pick behind", () => {
    expect(() =>
      buildEmergencySource({
        baseSha: base,
        picks: [{ number: 3, sha: clash }],
        dispatchSha: dispatch,
        branch: "hotfix/v5.1.91",
        git,
        log: () => {},
      }),
    ).toThrow(/#3 .* does not apply to the base \(conflicts: src\/app\.ts\)\. Add the merged PRs it builds on/)
    expect(existsSync(join(repo, ".git", "CHERRY_PICK_HEAD"))).toBe(false)
    expect(git(["status", "--porcelain"]).trim()).toBe("")
  })
})
