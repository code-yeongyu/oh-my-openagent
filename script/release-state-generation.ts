import { execFileSync } from "node:child_process"
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { projectRelease, textAt, verifyProjection } from "./overlapping-release.ts"
import {
  commitAt,
  olderLandingRefusals,
  RELEASE_SCHEMA_FILES,
  stampRefusals,
  treeAt,
  versionRefusals,
} from "./release-state-paths.mjs"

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
  const pin = commitAt(stamp).parents[0] ?? `${stamp}^1`
  const manifest = `${stamp}:packages/omo-native/package.json`
  // Anything but a file there stops the run, as reading it with git show did.
  if (treeAt(stamp).get("packages/omo-native/package.json")?.type !== "blob") JSON.parse(git("show", manifest))
  const refusals = stampRefusals(pin, stamp)
  const native: string = JSON.parse(textAt(git, manifest)).version
  refuse([...refusals, ...versionRefusals(pin, stamp, version, native)])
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
  if (commitAt(landing).parents.join(" ") !== `${base} ${stamp}`) throw new Error("wrong landing parents")
  verifyProjection(git, base, landing, proof.expected)
  if (proof.older) return refuse(olderLandingRefusals(base, landing, proof))
  refuse([...stampRefusals(base, landing), ...versionRefusals(base, landing, version, native)])
  for (const path of RELEASE_SCHEMA_FILES) {
    const expected = treeAt(stamp).get(path) ?? treeAt(base).get(path)
    if (JSON.stringify(treeAt(landing).get(path)) !== JSON.stringify(expected))
      throw new Error(`landing does not preserve release schema bytes: ${path}`)
  }
}

// One git writes every text. The texts pass through files outside the checkout, so no checkout filter touches them.
function writeBlobs(texts: readonly string[]): string[] {
  if (!texts.length) return []
  const dir = mkdtempSync(join(tmpdir(), "release-notes-"))
  try {
    const files = texts.map((text, index) => {
      const file = join(dir, String(index))
      writeFileSync(file, text)
      return file
    })
    const args = ["hash-object", "-w", "--no-filters", "--stdin-paths"]
    return execFileSync("git", args, { input: files.map((file) => `${file}\n`).join(""), encoding: "utf8" })
      .trim()
      .split("\n")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

// Stage only the projection. Writing blobs straight to the index also avoids checkout filters and symlink traversal.
function stageNotes({ remaining, writes }: Stamp["proof"]): void {
  const edits = remaining.map((path) => `0 ${"0".repeat(40)}\t${path}\0`)
  const paths = [...writes.keys()]
  writeBlobs([...writes.values()]).forEach((id, index) => {
    edits.push(`100644 ${id}\t${paths[index]}\0`)
  })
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
        env: { ...process.env, RELEASE_STATE_BASE_SHA: base, VERSION: version, OMO_AI_VERSION: native },
        stdio: "inherit",
      },
    )
    // The schemas describe the published cut, not unreleased changes on dev (#13256).
    const schemas = RELEASE_SCHEMA_FILES.filter((path) => treeAt(stamp).has(path))
    if (schemas.length) git("restore", "--staged", `--source=${stamp}`, "--", ...schemas)
    // A genuinely old stamp may predate one of the schema assets altogether.
    const baseSchemas = RELEASE_SCHEMA_FILES.filter((path) => !treeAt(stamp).has(path) && treeAt(base).has(path))
    if (baseSchemas.length) git("restore", "--staged", `--source=${base}`, "--", ...baseSchemas)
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
