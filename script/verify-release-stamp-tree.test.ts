import { afterAll, beforeAll, expect, test } from "bun:test"
import { execFileSync, spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { RELEASE_SCHEMA_FILES } from "./release-state-paths.mjs"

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
const nativeArtifact = "packages/omo-native/bin/lib/service-auth.generated.js"
// The release-written config schema (#13256): the fixture generator writes it from schema-source.txt, which the pin
// already changed after its last release, so the pin's committed copy is stale and the stamp must refresh it.
const [schema] = RELEASE_SCHEMA_FILES
// The omo-sdk chunks are named for the build stamp, which digests the version, so a release renames them (#16497).
const chunkDir = "packages/omo-senpi/plugin/runtime/omo-sdk"
const sdkStamp = `${chunkDir}/stamp.json`
const chunk = (version: string) => `${chunkDir}/chunk-demo-${`v${version.replaceAll(".", "_")}`.padEnd(16, "x")}.js`
// The traced bundle-inputs map names those chunks, so a release rewrites it too; the fixture generator writes the
// chunk listing, and its --check mode refuses a missing or different map, as bundle-inputs.mjs does.
const bundleInputs = "packages/omo-senpi/bundle-inputs.json"
const bundleInputsMap = (version: string) => `${JSON.stringify([chunk(version)])}\n`
const codexArtifact = "packages/omo-codex/scripts/install-dist/install-local.mjs"
const schemaPolicy = "script/release-written-schemas.ts"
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
    scripts: {
      "bundle-inputs": "node packages/omo-senpi/plugin/scripts/bundle-inputs.mjs",
      "bundle-inputs:check": "node packages/omo-senpi/plugin/scripts/bundle-inputs.mjs --check",
      "brand-logo:check": "true",
    },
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
  write(nativeArtifact, "1.0.0\n")
  write(extension, "1.0.0")
  write(chunk("1.0.0"), "1.0.0")
  write(sdkStamp, bundleInputsMap("1.0.0"))
  write(codexArtifact, "1.0.0\n")
  write(bundleInputs, bundleInputsMap("1.0.0"))
  write(
    "packages/omo-senpi/plugin/scripts/bundle-inputs.mjs",
    `import fs from 'node:fs';
    const map=JSON.stringify(fs.readdirSync('${chunkDir}').filter((name)=>name.startsWith('chunk-')).map((name)=>'${chunkDir}/'+name))+'\\n';
    if(process.argv.includes('--check')) {
      if(!fs.existsSync('${bundleInputs}')||fs.readFileSync('${bundleInputs}','utf8')!==map) { console.error('${bundleInputs} is not current'); process.exit(1) }
    } else fs.writeFileSync('${bundleInputs}',map);`,
  )
  write(
    "packages/omo-senpi/plugin/scripts/build-extension.mjs",
    `import fs from 'node:fs';
    const v=JSON.parse(fs.readFileSync('package.json')).version;
    const chunk=(x)=>'${chunkDir}/chunk-demo-'+('v'+x.replaceAll('.','_')).padEnd(16,'x')+'.js';
    const chunks=()=>fs.readdirSync('${chunkDir}').filter((name)=>name.startsWith('chunk-')).map((name)=>'${chunkDir}/'+name);
    if(process.argv.includes('--check')) {
      if(fs.readFileSync('${extension}','utf8')!==v) process.exit(1)
      if(chunks().join()!==chunk(v)||fs.readFileSync(chunk(v),'utf8')!==v) process.exit(1)
    } else {
      fs.writeFileSync('${extension}',v);
      for(const old of chunks()) fs.rmSync(old);
      fs.writeFileSync(chunk(v),v);
      fs.writeFileSync('${sdkStamp}',JSON.stringify([chunk(v)])+'\\n');
    }`,
  )
  write("schema-source.txt", "since the last release\n")
  for (const path of RELEASE_SCHEMA_FILES) write(path, "last release\n")
  write(schemaPolicy, "export {}")
  write(
    "script/build-schema.ts",
    `import fs from 'node:fs';
    const dir=process.argv[2]??'dist';fs.mkdirSync(dir,{recursive:true});
    for(const name of ['omo.schema.json','oh-my-opencode.schema.json'])
      fs.writeFileSync(dir+'/'+name,fs.readFileSync('schema-source.txt'));`,
  )
  write(
    "script/build-service-auth.ts",
    `import { readFileSync, writeFileSync } from "node:fs";
    const version = JSON.parse(readFileSync("packages/omo-native/package.json", "utf8")).version;
    writeFileSync("${nativeArtifact}", version + "\\n");`,
  )
  write("script/build-remote-sdk.ts", "export {}")
  write(
    "script/build-codex-install.ts",
    `import fs from 'node:fs';
    fs.writeFileSync('${codexArtifact}',JSON.parse(fs.readFileSync('package.json')).version+'\\n');`,
  )
  write("packages/omo-senpi/plugin/scripts/build-install.mjs", "export {}")
  write(
    "script/codex-install-bundle-freshness.test.ts",
    `import {test,expect} from 'bun:test';
    import {execFileSync} from 'node:child_process';
    test('tracked fixture Codex artifact',async()=>expect(execFileSync('git',['show',':${codexArtifact}'],{encoding:'utf8'}))
      .toBe((await Bun.file('package.json').json()).version+'\\n'));`,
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
  "migrated",
  "dist-only-schema",
  "stale-codex-artifact",
  "partial-version",
  "unchanged-platform",
  "forged-runtime",
  "extra-runtime",
  "edited-notes",
  "retained-fragment",
  "extra-source",
  "stale-schema",
  "kept-old-chunk",
  "dropped-new-chunk",
  "stale-bundle-inputs",
] as const)("the exact stamp tree is verified for %s", (variant) => {
  git("checkout", "-q", "--detach", "--force", pin)
  git("clean", "-fdq")
  const migrated = variant === "migrated"
  if (migrated) {
    git("rm", extension, codexArtifact, bundleInputs, sdkStamp, chunk("1.0.0"))
    write("script/regenerable-dev-artifacts.mjs", "export {}")
    for (const script of [
      "packages/omo-senpi/plugin/scripts/build-extension.mjs",
      "packages/omo-senpi/plugin/scripts/build-install.mjs",
      "script/build-codex-install.ts",
      "script/codex-install-bundle-freshness.test.ts",
    ]) write(script, "throw new Error('the migrated pin does not verify tracked generated artifacts')\n")
  }
  if (variant === "dist-only-schema") {
    git("rm", schemaPolicy)
    write("script/build-schema.ts", "throw new Error('the historical generator must not be asked to write assets')\n")
  }
  if (migrated || variant === "dist-only-schema") {
    git("add", "-A")
    git("commit", "-qm", `${variant} pin`)
  }
  const basis = git("rev-parse", "HEAD")
  write("package.json", packageJson("1.0.1"))
  if (variant !== "partial-version") {
    write("packages/omo-native/package.json", '{"version":"1.0.1"}')
    for (const path of adapters) {
      if (variant !== "unchanged-platform" || !path.includes("oh-my-opencode-linux")) write(path, '{"version":"1.0.1"}')
    }
    write(nativeArtifact, variant === "forged-runtime" ? "stale\n" : "1.0.1\n")
    if (!migrated) {
      write(extension, "1.0.1")
      write(codexArtifact, variant === "stale-codex-artifact" ? "stale\n" : "1.0.1\n")
      if (variant !== "kept-old-chunk") rmSync(join(repo, chunk("1.0.0")))
      if (variant !== "dropped-new-chunk") write(chunk("1.0.1"), "1.0.1")
      write(sdkStamp, bundleInputsMap("1.0.1"))
      if (variant !== "stale-bundle-inputs") write(bundleInputs, bundleInputsMap("1.0.1"))
    }
  }
  write("CHANGELOG.md", variant === "edited-notes" ? "unexpected\n" : "expected release entry\n")
  if (variant !== "retained-fragment") rmSync(join(repo, fragment))
  if (variant === "extra-runtime") write("packages/omo-native/bin/lib/remote-sdk.generated.js", "not built")
  if (variant === "extra-source") write("src/unrelated.ts", "export {}")
  if (variant !== "dist-only-schema") {
    for (const path of RELEASE_SCHEMA_FILES)
      if (variant !== "stale-schema" || path !== schema) write(path, "since the last release\n")
  }
  git("add", "-A")
  git("commit", "-qm", variant)
  const result = spawnSync("node", [verifier, basis, git("rev-parse", "HEAD"), "1.0.1", "1.0.1"], {
    cwd: repo,
    env,
    encoding: "utf8",
  })
  expect(result.status, result.stderr).toBe(["valid", "migrated", "dist-only-schema"].includes(variant) ? 0 : 1)
  if (variant === "edited-notes" || variant === "retained-fragment")
    expect(result.stderr).toContain("release notes differ")
  if (variant === "extra-runtime")
    expect(result.stderr).toContain(
      "generated bytes differ from stamp: packages/omo-native/bin/lib/remote-sdk.generated.js",
    )
  if (variant === "kept-old-chunk")
    expect(result.stderr).toContain(`generated bytes differ from stamp: ${chunk("1.0.0")}`)
  if (variant === "dropped-new-chunk") expect(result.stderr).toContain("untracked generator outputs")
  if (variant === "stale-bundle-inputs")
    expect(result.stderr).toContain(`generated bytes differ from stamp: ${bundleInputs}`)
  if (variant === "forged-runtime")
    expect(result.stderr).toContain(`generated bytes differ from stamp: ${nativeArtifact}`)
  if (variant === "stale-codex-artifact") expect(result.stderr).toContain("tracked fixture Codex artifact")
  if (variant === "extra-source") expect(result.stderr).toContain("outside RELEASE_STATE_PATHS")
  if (variant === "stale-schema") expect(result.stderr).toContain(`generated bytes differ from stamp: ${schema}`)
  if (variant === "partial-version") {
    expect(result.stderr).toContain("packages/omo-native/package.json: expected release version 1.0.1")
    expect(result.stderr).toContain("packages/omo-senpi/package.json: expected release version 1.0.1")
  }
  if (variant === "unchanged-platform")
    expect(result.stderr).toContain("packages/oh-my-opencode-linux-x64/package.json: expected release version")
}, 20_000)

test("both parent dispatch and direct child tagging require successful exact-stamp verification for a pin", () => {
  const { jobs } = Bun.YAML.parse(
    readFileSync(new URL("../.github/workflows/publish.yml", import.meta.url), "utf8"),
  ) as {
    jobs: Record<string, { needs: string[]; if: string; permissions: Record<string, string> }>
  }
  for (const key of ["dispatch-provenance-safe-publish", "tag-prepared-source"]) {
    expect(jobs[key]?.needs).toContain("verify-exact-pinned-stamp")
    expect(jobs[key]?.if).toContain("needs.verify-exact-pinned-stamp.result == 'success'")
    expect(jobs[key]?.if).toContain(
      "inputs.lazycodex_only == true && needs.verify-exact-pinned-stamp.result == 'skipped'",
    )
    expect(jobs[key]?.if).toContain("inputs.emergency_prs != '' && needs.verify-exact-pinned-stamp.result == 'skipped'")
    expect(jobs[key]?.if).not.toContain("inputs.source_sha == ''")
  }
  expect(jobs["verify-exact-pinned-stamp"]?.permissions).toEqual({ contents: "read" })
})

// Release contract (#16497, #14818): a pinned stamp's bytes are reproduced before its release branch is pushed; 5.1.103
// reached dev and then failed this proof, declaring a version nothing published.
test("a pinned stamp is reproduced before its release branch is pushed", () => {
  const { jobs } = Bun.YAML.parse(
    readFileSync(new URL("../.github/workflows/publish.yml", import.meta.url), "utf8"),
  ) as { jobs: Record<string, { steps: { id?: string; if?: string; run?: string }[] }> }
  // The proof runs in the keyless generation job; the push is in prepare-release-state, which needs it (#16569).
  const steps = jobs["generate-release-state"]?.steps ?? []
  const proof = steps.find((step) => step.id === "verify_stamp")
  expect(proof?.if).toBe("steps.prepare.outputs.needs_push == 'true' && inputs.source_sha != ''")
  const push = jobs["prepare-release-state"] as { needs?: string[]; steps: { id?: string }[] } | undefined
  expect(push?.needs).toContain("generate-release-state")
  expect(push?.steps.some((step) => step.id === "release_branch")).toBe(true)
  expect(steps.some((step) => step.id === "release_branch")).toBe(false)
  const run = proof?.run ?? ""
  expect(run).toContain(`.jobs["verify-exact-pinned-stamp"].steps[] | select(.id == "verify") | .run`)
  expect(run).toContain("grep -qx 'independent_ci_required=true'")
  expect(jobs["verify-exact-pinned-stamp"]?.steps.some((step) => step.id === "verify")).toBe(true)
})

test("release metadata is authoritative even when the stamp requests independent CI", () => {
  const workflow = Bun.YAML.parse(
    readFileSync(new URL("../.github/workflows/publish.yml", import.meta.url), "utf8"),
  ) as {
    jobs: Record<string, { needs: string[]; steps: { id?: string; env?: Record<string, string>; run?: string }[] }>
  }
  const job = workflow.jobs["verify-exact-pinned-stamp"]
  expect(job?.needs).toContain("release-metadata")
  const step = job?.steps.find((entry) => entry.id === "verify")
  expect(step?.env?.VERSION).toBe("${{ needs.release-metadata.outputs.version }}")
  expect(step?.env?.NATIVE_VERSION).toBe("${{ needs.release-metadata.outputs.omo_ai_version }}")
  const run = step?.run ?? ""
  const versions = run.indexOf('--check-versions "$PIN" "$STAMP" "$VERSION" "$NATIVE_VERSION"')
  expect(versions).toBeGreaterThan(-1)
  expect(versions).toBeLessThan(run.indexOf("independent_ci_required=true"))
})
