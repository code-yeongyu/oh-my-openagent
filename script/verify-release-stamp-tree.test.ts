import { afterAll, beforeAll, expect, test } from "bun:test"
import { execFileSync, spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const verifier = fileURLToPath(new URL("./verify-release-stamp-tree.mjs", import.meta.url))
const repo = mkdtempSync(join(tmpdir(), "exact-release-tree-"))
const home = mkdtempSync(join(tmpdir(), "exact-release-home-"))
const env = { ...process.env, HOME: home, GIT_CONFIG_NOSYSTEM: "1" }
const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, env, encoding: "utf8" }).trim()
const write = (name: string, text: string) => {
  const path = join(repo, name)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text)
}
const extension = "packages/omo-senpi/plugin/extensions/demo.js"
const fragment = "changes/unreleased/1.md"
const adapters = [
  "packages/omo-senpi/package.json",
  "packages/omo-senpi/plugin/package.json",
  "packages/omo-codex/package.json",
  "packages/omo-codex/plugin/package.json",
  "packages/omo-codex/plugin/.codex-plugin/plugin.json",
  "packages/oh-my-opencode-linux-x64/package.json",
  "packages/omo-codex/plugin/components/demo/package.json",
]
const packageJson = (version: string) =>
  JSON.stringify({
    name: "proof-fixture",
    version,
    scripts: { "bundle-inputs:check": "true" },
  })
let pin: string
beforeAll(() => {
  git("init", "-q")
  git("config", "user.name", "Fixture")
  git("config", "user.email", "test@example.invalid")
  write("package.json", packageJson("1.0.0"))
  write("packages/omo-native/package.json", '{"version":"1.0.0"}')
  for (const path of adapters) write(path, '{"version":"1.0.0"}')
  write("CHANGELOG.md", "original\n")
  write(fragment, "expected release entry\n")
  write(
    "script/stamp-release-changelog.ts",
    `import {readFileSync,writeFileSync,unlinkSync} from 'node:fs';
    writeFileSync('CHANGELOG.md',readFileSync('${fragment}')); unlinkSync('${fragment}');`,
  )
  // Generated outputs are not tracked (#13192): the build writes them into an ignored path, and the verifier builds them
  // at the stamp. FIXTURE_STRAY makes the build also write an output git does not ignore; FIXTURE_TOUCH makes it rewrite a
  // tracked file.
  write(".gitignore", "/packages/omo-senpi/plugin/extensions/\nnode_modules/\n")
  write(
    "script/build-generated.ts",
    `import fs from 'node:fs';
    const v=JSON.parse(fs.readFileSync('package.json','utf8')).version;
    fs.mkdirSync('packages/omo-senpi/plugin/extensions',{recursive:true});
    fs.writeFileSync('${extension}',v);
    if(process.env.FIXTURE_STRAY) fs.writeFileSync('packages/omo-senpi/plugin/stray.js',v);
    if(process.env.FIXTURE_TOUCH) fs.writeFileSync('CHANGELOG.md','rewritten by the build\\n');`,
  )
  execFileSync("bun", ["install", "--ignore-scripts"], { cwd: repo, env })
  git("add", "-A")
  git("commit", "-qm", "pin")
  pin = git("rev-parse", "HEAD")
})
afterAll(() => {
  rmSync(repo, { force: true, recursive: true })
  rmSync(home, { force: true, recursive: true })
})

test.each([
  "valid",
  "partial-version",
  "unchanged-platform",
  "generated-in-stamp",
  "stray-output",
  "build-rewrites-tracked",
  "edited-notes",
  "retained-fragment",
  "extra-source",
] as const)("the exact stamp tree is verified for %s", (variant) => {
  git("checkout", "-q", "--detach", "--force", pin)
  git("clean", "-fdxq", "-e", "node_modules")
  write("package.json", packageJson("1.0.1"))
  if (variant !== "partial-version") {
    write("packages/omo-native/package.json", '{"version":"1.0.1"}')
    for (const path of adapters) {
      if (variant !== "unchanged-platform" || !path.includes("oh-my-opencode-linux")) write(path, '{"version":"1.0.1"}')
    }
  }
  write("CHANGELOG.md", variant === "edited-notes" ? "unexpected\n" : "expected release entry\n")
  if (variant !== "retained-fragment") rmSync(join(repo, fragment))
  if (variant === "generated-in-stamp") {
    write(extension, "1.0.1")
    git("add", "-f", extension)
  }
  if (variant === "extra-source") write("src/unrelated.ts", "export {}")
  git("add", "-A")
  git("commit", "-qm", variant)
  const result = spawnSync("node", [verifier, pin, git("rev-parse", "HEAD"), "1.0.1", "1.0.1"], {
    cwd: repo,
    env: {
      ...env,
      ...(variant === "stray-output" ? { FIXTURE_STRAY: "1" } : {}),
      ...(variant === "build-rewrites-tracked" ? { FIXTURE_TOUCH: "1" } : {}),
    },
    encoding: "utf8",
  })
  expect(result.status, result.stderr).toBe(variant === "valid" ? 0 : 1)
  if (variant === "edited-notes" || variant === "retained-fragment")
    expect(result.stderr).toContain("release notes differ")
  if (variant === "generated-in-stamp") expect(result.stderr).toContain(`${extension}: outside RELEASE_STATE_PATHS`)
  if (variant === "stray-output") expect(result.stderr).toContain("untracked generator outputs")
  if (variant === "build-rewrites-tracked")
    expect(result.stderr).toContain("the build changed tracked files at the stamp: CHANGELOG.md")
  if (variant === "extra-source") expect(result.stderr).toContain("outside RELEASE_STATE_PATHS")
  if (variant === "partial-version") {
    expect(result.stderr).toContain("packages/omo-native/package.json: expected release version 1.0.1")
    expect(result.stderr).toContain("packages/omo-senpi/package.json: expected release version 1.0.1")
  }
  if (variant === "unchanged-platform")
    expect(result.stderr).toContain("packages/oh-my-opencode-linux-x64/package.json: expected release version")
})
