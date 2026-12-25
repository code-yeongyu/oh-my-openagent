/// <reference types="bun-types" />

// npm-dist-tag-rollback.yml moves an npm dist-tag of every omo package, including `latest` for a rollback. These cases
// run the shipped script against a fake registry (npm) and a fake GitHub role API (gh) on PATH.

import { afterAll, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { removeTreeSync } from "../test-support/remove-tree"
import { hermeticBashEnv, POSIX_WORKFLOW_ONLY } from "./fixtures/workflow-shell"

const posixBashTest = test.skipIf(POSIX_WORKFLOW_ONLY || spawnSync("bash", ["-c", "exit 0"]).status !== 0)

const SCRIPT = new URL("../.github/scripts/npm-dist-tag-move.sh", import.meta.url).pathname
const PLATFORMS = [
  "darwin-arm64",
  "darwin-x64",
  "darwin-x64-baseline",
  "linux-x64",
  "linux-x64-baseline",
  "linux-arm64",
  "linux-x64-musl",
  "linux-x64-musl-baseline",
  "linux-arm64-musl",
  "windows-x64",
  "windows-x64-baseline",
  "windows-arm64",
]
const MAIN = ["oh-my-opencode", ...PLATFORMS.map((p) => `oh-my-opencode-${p}`), "oh-my-openagent", "omo-ai"]

let root: string | undefined
function getRoot(): string {
  if (root === undefined) root = mkdtempSync(join(tmpdir(), "npm-dist-tag-rollback-"))
  return root
}

// The registry is two files: `published` lists "<pkg>@<version>" lines, `tags` lists "<pkg> <tag> <version>" lines.
// A package named in `sticky` accepts dist-tag writes but keeps serving its old tag.
const FAKE_NPM = `#!/usr/bin/env bash
echo "npm $*" >> "$FAKE/calls"
case "$1 $2" in
  "view "*)
    target="$2"; field="$3"
    if [ "$field" = version ]; then grep -qxF "$target" "$FAKE/published" && echo "\${target##*@}"; exit 0; fi
    tag="\${field#dist-tags.}"; awk -v p="$target" -v t="$tag" '$1==p && $2==t {print $3}' "$FAKE/tags"; exit 0 ;;
  "dist-tag add")
    spec="$3"; tag="$4"; pkg="\${spec%@*}"; ver="\${spec##*@}"
    grep -qxF "$pkg" "$FAKE/sticky" 2>/dev/null && exit 0
    awk -v p="$pkg" -v t="$tag" '!($1==p && $2==t)' "$FAKE/tags" > "$FAKE/tags.new"
    echo "$pkg $tag $ver" >> "$FAKE/tags.new"; mv "$FAKE/tags.new" "$FAKE/tags"; exit 0 ;;
esac
exit 1
`
const FAKE_GH = `#!/usr/bin/env bash
login="\${2#*/collaborators/}"; login="\${login%/permission}"
for entry in $ROLES; do [ "\${entry%%=*}" = "$login" ] && { echo "\${entry#*=}"; exit 0; }; done
echo none
`

interface Run {
  status: number | null
  stdout: string
  calls: string[]
  tags: string
  summary: string
  output: string
}

let caseNumber = 0
function run(env: Record<string, string>, registry: { published: string[]; tags: string[]; sticky?: string[] }): Run {
  const dir = join(getRoot(), `case-${++caseNumber}`)
  const bin = join(dir, "bin")
  mkdirSync(bin, { recursive: true })
  writeFileSync(join(bin, "npm"), FAKE_NPM)
  writeFileSync(join(bin, "gh"), FAKE_GH)
  chmodSync(join(bin, "npm"), 0o755)
  chmodSync(join(bin, "gh"), 0o755)
  writeFileSync(join(dir, "published"), `${registry.published.join("\n")}\n`)
  writeFileSync(join(dir, "tags"), `${registry.tags.join("\n")}\n`)
  writeFileSync(join(dir, "sticky"), `${(registry.sticky ?? []).join("\n")}\n`)
  writeFileSync(join(dir, "calls"), "")
  const result = spawnSync("bash", [SCRIPT], {
    encoding: "utf8",
    env: hermeticBashEnv(join(dir, "tmp"), {
      PATH: `${bin}:${process.env.PATH}`,
      FAKE: dir,
      GITHUB_STEP_SUMMARY: join(dir, "summary"),
      GITHUB_OUTPUT: join(dir, "output"),
      READBACK_DELAYS: "0 0",
      ROLES: "owner=admin",
      ACTOR: "owner",
      TRIGGERING_ACTOR: "owner",
      REF: "refs/heads/dev",
      NODE_AUTH_TOKEN: "fake-token",
      ...env,
    }),
  })
  const text = (name: string) => {
    try {
      return readFileSync(join(dir, name), "utf8")
    } catch {
      return ""
    }
  }
  return {
    status: result.status,
    stdout: result.stdout + result.stderr,
    calls: text("calls").split("\n").filter(Boolean),
    tags: text("tags"),
    summary: text("summary"),
    output: text("output"),
  }
}

/** A registry where every main package has 5.1.87 and 5.1.88 published and `latest` (and omo-ai `beta`) on 5.1.88. */
function stableRegistry() {
  return {
    published: [...MAIN, "lazycodex-ai"].flatMap((pkg) => [`${pkg}@5.1.87`, `${pkg}@5.1.88`]),
    tags: [...MAIN.map((pkg) => `${pkg} latest 5.1.88`), "lazycodex-ai latest 5.1.88", "omo-ai beta 5.1.88"],
  }
}

const rollback = { VERSION: "5.1.87", DIST_TAG: "latest", CONFIRM: "5.1.87", REASON: "5.1.88 crashes at start" }
const moves = (r: Run) => r.calls.filter((call) => call.startsWith("npm dist-tag add"))

describe.skipIf(POSIX_WORKFLOW_ONLY)("npm-dist-tag-rollback", () => {
  afterAll(() => {
    if (root !== undefined) {
      removeTreeSync(root, { maxRetries: 10, retryDelay: 200 })
      root = undefined
    }
  })

  describe("npm-dist-tag-rollback latest", () => {
    posixBashTest("moves latest for every package, beta along with it, and reads every tag back", () => {
      const r = run(rollback, stableRegistry())
      expect(r.status).toBe(0)
      for (const pkg of [...MAIN, "lazycodex-ai"]) expect(r.tags).toContain(`${pkg} latest 5.1.87`)
      expect(r.tags).toContain("omo-ai beta 5.1.87")
      expect(moves(r).at(-1)).toBe("npm dist-tag add omo-ai@5.1.87 beta")
      expect(r.output).toContain('installer_channels=["latest","beta"]')
      expect(r.summary).toContain("5.1.88 crashes at start")
      expect(r.summary).toContain("| `omo-ai` | `latest` | `5.1.88` | `5.1.87` | ok |")
    })

    posixBashTest("refuses without confirm, a reason, the dev ref or a maintainer before any move", () => {
      const refusals: Array<[Record<string, string>, string]> = [
        [{ CONFIRM: "" }, "confirm=5.1.87"],
        [{ REASON: " " }, "needs a reason"],
        [{ REF: "refs/heads/feature" }, "--ref dev"],
        [{ ROLES: "owner=write" }, "only admin or maintain may move latest"],
        [{ VERSION: "5.1.89-beta.1", CONFIRM: "5.1.89-beta.1" }, "move dist_tag=beta instead"],
      ]
      for (const [override, message] of refusals) {
        const r = run({ ...rollback, ...override }, stableRegistry())
        expect(r.status).toBe(1)
        expect(r.stdout).toContain(message)
        expect(moves(r)).toEqual([])
        expect(r.summary).toContain("failed in validate")
      }
    })

    posixBashTest("refuses a version a required package never published, before moving anything", () => {
      const registry = stableRegistry()
      registry.published = registry.published.filter((line) => line !== "oh-my-opencode-linux-x64@5.1.87")
      const r = run(rollback, registry)
      expect(r.status).toBe(1)
      expect(r.stdout).toContain("oh-my-opencode-linux-x64@5.1.87")
      expect(moves(r)).toEqual([])
    })

    posixBashTest(
      "with skip_omo_ai, promotes a version omo-ai never published and leaves its tags alone (#17766)",
      () => {
        const registry = stableRegistry()
        registry.published = registry.published.filter((line) => line !== "omo-ai@5.1.87")
        const refused = run(rollback, registry)
        expect(refused.status).toBe(1)
        expect(refused.stdout).toContain("omo-ai@5.1.87")
        expect(moves(refused)).toEqual([])

        const r = run({ ...rollback, SKIP_OMO_AI: "true" }, registry)
        expect(r.status).toBe(0)
        for (const pkg of MAIN.filter((name) => name !== "omo-ai")) expect(r.tags).toContain(`${pkg} latest 5.1.87`)
        expect(r.tags).toContain("omo-ai latest 5.1.88")
        expect(r.tags).toContain("omo-ai beta 5.1.88")
        expect(r.calls.some((call) => call.includes("omo-ai"))).toBe(false)
      },
    )

    posixBashTest("skips lazycodex-ai and legacy platform packages the target version never published", () => {
      const registry = stableRegistry()
      registry.published = registry.published.filter((line) => line !== "lazycodex-ai@5.1.87")
      const r = run(rollback, registry)
      expect(r.status).toBe(0)
      expect(r.tags).toContain("lazycodex-ai latest 5.1.88")
      expect(moves(r).some((call) => call.includes("oh-my-openagent-"))).toBe(false)
    })

    posixBashTest("dry run validates and plans but moves nothing and moves no installer channel", () => {
      const r = run({ ...rollback, DRY_RUN: "true", NODE_AUTH_TOKEN: "" }, stableRegistry())
      expect(r.status).toBe(0)
      expect(moves(r)).toEqual([])
      expect(r.output).toContain("installer_channels=[]")
      expect(r.summary).toContain("| `omo-ai` | `latest` | `5.1.88` | `5.1.87` | planned |")
    })

    posixBashTest("fails naming the package whose tag does not read back", () => {
      const r = run(rollback, { ...stableRegistry(), sticky: ["oh-my-openagent"] })
      expect(r.status).toBe(1)
      expect(r.stdout).toContain("oh-my-openagent latest=5.1.88 (want 5.1.87)")
      expect(r.summary).toContain("failed in read-back")
      expect(r.output).not.toContain("installer_channels")
    })
  })

  describe("npm-dist-tag-rollback beta", () => {
    posixBashTest("moves beta without confirm or a maintainer role, and leaves latest alone", () => {
      const r = run({ VERSION: "5.1.88", DIST_TAG: "beta", ROLES: "owner=write" }, stableRegistry())
      expect(r.status).toBe(0)
      expect(r.tags).toContain("oh-my-opencode beta 5.1.88")
      expect(r.tags).toContain("omo-ai latest 5.1.88")
      expect(moves(r)).not.toContain("npm dist-tag add omo-ai@5.1.88 beta")
      expect(r.output).toContain('installer_channels=["beta"]')
    })
  })
})
