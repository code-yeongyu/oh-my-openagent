import { execFileSync } from "node:child_process"
import { appendFileSync } from "node:fs"
import { projectRelease, verifyProjection } from "./overlapping-release.ts"
import { olderLandingRefusals, RELEASE_SCHEMA_FILES, stampRefusals, versionRefusals } from "./release-state-paths.mjs"

export function git(...args: string[]): string {
  return execFileSync("git", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
}

export function resolve(ref: string): string {
  return git("rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`).trim()
}

function refuse(errors: string[]): void {
  if (errors.length) throw new Error(errors.join("; "))
}

// What the published cut says about itself. No base is involved, so one cut proven against two bases is read once.
export function readStamp(stamp: string, tag: string) {
  const version = tag.slice(1)
  const native: string = JSON.parse(git("show", `${stamp}:packages/omo-native/package.json`)).version
  const pin = `${stamp}^1`
  refuse([...stampRefusals(pin, stamp), ...versionRefusals(pin, stamp, version, native)])
  return { stamp, tag, version, native }
}

export function projectStamp(cut: ReturnType<typeof readStamp>, base: string) {
  return { ...cut, base, proof: projectRelease(git, cut.stamp, base, cut.tag) }
}

export type Stamp = ReturnType<typeof projectStamp>

export function inspectStamp(base: string, stamp: string, tag: string): Stamp {
  return projectStamp(readStamp(stamp, tag), base)
}

export function verifyLanding({ base, stamp, proof, version, native }: Stamp, landing: string): void {
  if (git("show", "-s", "--format=%P", landing).trim() !== `${base} ${stamp}`) throw new Error("wrong landing parents")
  verifyProjection(git, base, landing, proof.expected)
  if (proof.older) return refuse(olderLandingRefusals(base, landing, proof))
  refuse([...stampRefusals(base, landing), ...versionRefusals(base, landing, version, native)])
  git("diff", "--quiet", stamp, landing, "--", ...RELEASE_SCHEMA_FILES)
}

// Stage only the projection. Writing blobs straight to the index also avoids checkout filters and symlink traversal.
function stageNotes({ remaining, writes }: Stamp["proof"]): void {
  const edits = remaining.map((path) => `0 ${"0".repeat(40)}\t${path}\0`)
  for (const [path, text] of writes) {
    const id = execFileSync("git", ["hash-object", "-w", "--stdin"], { input: text, encoding: "utf8" }).trim()
    edits.push(`100644 ${id}\t${path}\0`)
  }
  if (edits.length) execFileSync("git", ["update-index", "-z", "--index-info"], { input: edits.join("") })
}

// The disposable generation checkout starts at the base, never the stamp. No Git merge of assembled prose or
// generated chunks. On an older cut there is nothing to install or rebuild, even when it still has notes to add.
export function generateLanding(input: Stamp): string {
  const { base, stamp, tag, version, native, proof } = input
  if (!proof.older && !proof.remaining.length && !proof.reverted.length) {
    throw new Error(`cannot land superseded cut ${tag} with no remaining notes on ${proof.baseVersion}`)
  }
  if (resolve("HEAD") !== base) throw new Error("generation checkout is not the planned base")
  git("diff", "--quiet", base)
  if (!proof.older) {
    const procedure = git("show", `${process.env.GITHUB_SHA}:.github/scripts/release-state-stamp.sh`)
    execFileSync(
      "bash",
      ["-euo", "pipefail", "-c", `${procedure}\ninstall_release_dependencies\napply_release_stamp`],
      {
        env: { ...process.env, VERSION: version, OMO_AI_VERSION: native },
        stdio: "inherit",
      },
    )
    // The schemas describe the published cut, not unreleased changes on dev (#13256).
    for (const path of RELEASE_SCHEMA_FILES) {
      if (git("ls-tree", stamp, "--", path)) git("restore", "--staged", `--source=${stamp}`, "--", path)
    }
  }
  stageNotes(proof)
  const tree = git("write-tree").trim()
  const landing = git(
    "-c",
    "user.name=Dori",
    "-c",
    "user.email=369282262+doribot-ai@users.noreply.github.com",
    "commit-tree",
    tree,
    "-p",
    base,
    "-p",
    stamp,
    "-m",
    `Land release ${tag} on dev`,
    "-m",
    "Co-authored-by: YeonGyu-Kim <code.yeon.gyu@gmail.com>",
  ).trim()
  verifyLanding(input, landing)
  return landing
}

// publish.yml dry run: the stamp has not been tagged yet. Do not issue a wake or write a remote ref.
if (import.meta.main) {
  const { STAMP_SHA, VERSION, OMO_AI_VERSION, GITHUB_OUTPUT } = process.env
  if (!STAMP_SHA || !VERSION || !OMO_AI_VERSION || !GITHUB_OUTPUT) throw new Error("missing release metadata")
  const base = resolve("origin/dev")
  const input = inspectStamp(base, resolve(STAMP_SHA), `v${VERSION}`)
  if (input.native !== OMO_AI_VERSION) throw new Error("native release version differs from metadata")
  const landing = generateLanding(input)
  appendFileSync(GITHUB_OUTPUT, `landing_sha=${landing}\nlanding_base=${base}\n`)
  console.log(`Proved landing ${landing} on ${base} for ${input.tag}.`)
}
