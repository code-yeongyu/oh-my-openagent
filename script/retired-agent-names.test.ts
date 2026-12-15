/// <reference types="bun-types" />

import { describe, expect, onTestFinished, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { removeTreeSync } from "../test-support/remove-tree"

// Gate: retired Greek-myth agent names must not reappear in user-facing surfaces.
// PR-A governs code surfaces (skills, plugin README, runtime sources, shipped shared skills).
// PR-B appends docs/**, README*.md and packages/web/** entries to GOVERNED_SURFACES.

const REPO_ROOT = fileURLToPath(new URL("../", import.meta.url))

export interface GovernedSurface {
  /** Glob (repo-root relative, forward slashes) enumerating candidate files. */
  readonly glob: string
  /** Repo-root relative paths (forward slashes) matched against these are skipped. */
  readonly exclude?: readonly RegExp[]
  /** Also flag lowercase agent-context `oracle` usages (subagent_type/@oracle/agents.oracle). */
  readonly oracleAgentContext?: boolean
  /**
   * Only the six retired names apply; `sisyphus` and agent-context `oracle` stay legal. Used for
   * shared-skill sources whose OpenCode literals the senpi sync overlay re-routes
   * (`packages/omo-senpi/plugin/scripts/senpi-skill-roster-overlay.mjs`); the synced output is
   * gated separately by `packages/omo-senpi/src/skills-sync.test.ts`.
   */
  readonly retiredNamesOnly?: boolean
}

export const GOVERNED_SURFACES: readonly GovernedSurface[] = [
  { glob: "packages/omo-senpi/skills/**" },
  { glob: "packages/omo-senpi/plugin/README.md" },
  {
    glob: "packages/omo-senpi/src/**/*.ts",
    exclude: [/\.test\.ts$/, /^packages\/omo-senpi\/src\/components\/ultrawork\/generated-directive\.ts$/],
  },
  { glob: "packages/senpi-task/src/**/*.ts", exclude: [/\.test\.ts$/] },
  { glob: "packages/shared-skills/skills/{ulw-execute,refactor,review-work}/**", retiredNamesOnly: true },
]

/** Paths exempt everywhere (repo-root relative, forward slashes). */
const EXEMPT_PATHS: readonly RegExp[] = [
  /^CHANGELOG\.md$/,
  /(^|\/)changes\.md$/,
  /^packages\/shared-skills\/skills\/(visual-qa|debugging|ulw-plan)\//,
]

const RETIRED_NAME = /\b(?:sisyphus-junior|hephaestus|prometheus|atlas|metis|momus)\b/i
const SISYPHUS = /\bsisyphus\b/i
const SISYPHUS_ALLOWLIST = /Sisyphus Labs|justsisyphus|sisyphuslabs|sisyphus-dev-ai|\.sisyphus[/\\]|does it in 1 hour/
const ORACLE_AGENT_CONTEXT = /subagent_type\s*[:=]\s*["']?oracle\b|@oracle\b|agents\.oracle\b/
const ALLOWED_MARKER = "<!-- retired-name-allowed -->"
const ALLOWED_MARKER_LINE_END = new RegExp(`${ALLOWED_MARKER.replace(/[-/\\^$*+?.()|[\]{}]/g, "\\$&")}\\s*$`)
const MAX_ALLOWED_MARKERS = 6

function toPosix(path: string): string {
  return path.replaceAll("\\", "/")
}

function isExempt(relativePath: string, surface: GovernedSurface): boolean {
  if (EXEMPT_PATHS.some((pattern) => pattern.test(relativePath))) return true
  return (surface.exclude ?? []).some((pattern) => pattern.test(relativePath))
}

function lineViolates(line: string, surface: GovernedSurface): boolean {
  if (ALLOWED_MARKER_LINE_END.test(line)) return false
  if (RETIRED_NAME.test(line)) return true
  if (surface.retiredNamesOnly === true) return false
  if (SISYPHUS.test(line) && !SISYPHUS_ALLOWLIST.test(line)) return true
  if (surface.oracleAgentContext === true && ORACLE_AGENT_CONTEXT.test(line)) return true
  return false
}

async function governedFiles(surface: GovernedSurface, root = REPO_ROOT): Promise<string[]> {
  const files: string[] = []
  for await (const match of new Bun.Glob(surface.glob).scan({ cwd: root, onlyFiles: true })) {
    const relativePath = toPosix(match)
    if (isExempt(relativePath, surface)) continue
    files.push(relativePath)
  }
  return files.sort()
}

// Every line `lineViolates` can flag contains one of these words, case-insensitively, so git may pick the candidate
// lines and `lineViolates` still decides each one.
const CANDIDATE_WORDS = ["sisyphus", "hephaestus", "prometheus", "atlas", "metis", "momus", "oracle"]

function gitGrep(args: readonly string[], root: string): string {
  const result = spawnSync("git", ["grep", ...args], { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
  // git grep exits 1 when nothing matches; any other non-zero status is a failure.
  if (result.status !== 0 && result.status !== 1) throw new Error(`git grep failed: ${result.stderr}`)
  return result.stdout
}

/** The literal directory (or file) a glob starts with: the part before its first wildcard segment. */
function literalPrefix(glob: string): string {
  const segments = glob.split("/")
  const wildcard = segments.findIndex((segment) => /[*?[{]/.test(segment))
  return (wildcard === -1 ? segments : segments.slice(0, wildcard)).join("/")
}

/**
 * Candidate lines (path -> line number -> text) under the surfaces' roots. One native, multi-threaded `git grep` over
 * the working tree (tracked, untracked and ignored files, as the glob sees them) replaces reading every governed file
 * from JS, which took about 28 s on a loaded Windows runner (#16350).
 */
function candidateLines(surfaces: readonly GovernedSurface[], root: string): Map<string, Map<number, string>> {
  const words = CANDIDATE_WORDS.flatMap((word) => ["-e", word])
  const roots = [...new Set(surfaces.map((surface) => literalPrefix(surface.glob)))]
  const flags = ["--untracked", "--no-exclude-standard", "--text", "-n", "-z", "-i", "-F"]
  const output = gitGrep([...flags, ...words, "--", ...roots], root)
  const byPath = new Map<string, Map<number, string>>()
  for (const record of output.split("\n")) {
    // With -z each record is `path\0line\0text`; the text may itself contain NUL bytes.
    const [path = "", lineNumber = "", ...text] = record.split("\0")
    if (path.length === 0) continue
    const relativePath = toPosix(path)
    const lines = byPath.get(relativePath) ?? new Map<number, string>()
    lines.set(Number(lineNumber), text.join("\0"))
    byPath.set(relativePath, lines)
  }
  return byPath
}

async function scanSurfaces(surfaces: readonly GovernedSurface[], root = REPO_ROOT): Promise<string[]> {
  const candidates = candidateLines(surfaces, root)
  const violations: string[] = []
  for (const surface of surfaces) {
    for (const relativePath of await governedFiles(surface, root)) {
      for (const [lineNumber, line] of candidates.get(relativePath) ?? []) {
        if (lineViolates(line, surface)) violations.push(`${relativePath}:${lineNumber}: ${line.trim()}`)
      }
    }
  }
  return violations
}

// Tracked files whose working-tree text contains the marker. git searches the tree itself, so the case reads only the
// few files that carry the marker instead of every tracked file (#15151).
function trackedFilesWithMarker(): string[] {
  return gitGrep(["-l", "-z", "-F", "-e", ALLOWED_MARKER], REPO_ROOT)
    .split("\0")
    .filter((entry) => entry.length > 0)
    .map(toPosix)
}

describe("retired agent names gate", () => {
  test("governed surfaces resolve to at least one file each", async () => {
    const emptySurfaces: string[] = []
    for (const surface of GOVERNED_SURFACES) {
      if ((await governedFiles(surface)).length === 0) emptySurfaces.push(surface.glob)
    }
    expect(emptySurfaces).toEqual([])
  })

  test("no retired agent name appears in a governed surface", async () => {
    expect((await scanSurfaces(GOVERNED_SURFACES)).join("\n")).toBe("")
  })

  // Negative control for the scanner itself: git selects the candidate lines, so a fixture repository proves it still
  // reports violations wherever the glob finds the file (tracked, untracked, ignored, CRLF) and keeps every exemption.
  test("the scanner reports retired names in every governed working-tree file and honors every exemption", async () => {
    const root = mkdtempSync(join(tmpdir(), "omo-retired-names-"))
    onTestFinished(() => removeTreeSync(root, { maxRetries: 10, retryDelay: 200 }))
    const files: Record<string, string> = {
      ".gitignore": "gen/ignored.md\n",
      "gen/tracked.ts": "const ok = 1\nconst agent = 'Prometheus'\n",
      "gen/untracked.md": "ask momus\n",
      "gen/ignored.md": "Sisyphus says hi\n",
      "gen/crlf.md": "line one\r\nuse metis here\r\n",
      "gen/allowed.md": "atlas <!-- retired-name-allowed -->\nsee .sisyphus/plans and Sisyphus Labs\nsisyphus-junior\n",
      "gen/oracle.md": 'subagent_type: "oracle"\n',
      "gen/skip.test.ts": "hephaestus\n",
      "gen/changes.md": "hephaestus\n",
      "only/names.md": "plain sisyphus\nAtlas lives\n",
    }
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true })
      writeFileSync(join(root, path), text)
    }
    for (const args of [
      ["init", "-q"],
      ["add", ".gitignore", "gen/tracked.ts"],
    ]) {
      expect(spawnSync("git", args, { cwd: root }).status).toBe(0)
    }
    const surfaces: GovernedSurface[] = [
      { glob: "gen/**", exclude: [/\.test\.ts$/], oracleAgentContext: true },
      { glob: "only/**", retiredNamesOnly: true },
    ]
    expect(await scanSurfaces(surfaces, root)).toEqual([
      "gen/allowed.md:3: sisyphus-junior",
      "gen/crlf.md:2: use metis here",
      "gen/ignored.md:1: Sisyphus says hi",
      'gen/oracle.md:1: subagent_type: "oracle"',
      "gen/tracked.ts:2: const agent = 'Prometheus'",
      "gen/untracked.md:1: ask momus",
      "only/names.md:2: Atlas lives",
    ])
  })

  test(`at most ${MAX_ALLOWED_MARKERS} lines repo-wide end with the retired-name-allowed marker`, async () => {
    const markerLines: string[] = []
    for (const relativePath of trackedFilesWithMarker()) {
      const text = await Bun.file(join(REPO_ROOT, relativePath)).text()
      text.split(/\r?\n/).forEach((line, index) => {
        if (ALLOWED_MARKER_LINE_END.test(line)) markerLines.push(`${relativePath}:${index + 1}`)
      })
    }
    expect(markerLines.length <= MAX_ALLOWED_MARKERS ? "" : markerLines.join("\n")).toBe("")
  })
})
