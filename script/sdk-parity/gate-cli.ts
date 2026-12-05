import { checkThreadFold } from "./thread-fold/check"
import { stopAtWrongHead } from "./head-check"
import { execFileSync } from "node:child_process"
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { type Baseline, baselineProblems, ORIGINAL_PATH, PIN_PATH, UNRESOLVED_PATH } from "./baseline"
import { isolationProblems, prepareBaseTree, showAtRef } from "./base-tree"
import { capabilityClosures, ImportGraph } from "./closures"
import { gateReport, renderReport, type Side } from "./gate"
import { goldenProblems } from "./golden-check"
import { NATIVE_ENTRY_POINTS, nativeArgvInventory } from "./native-inventory"
import { loadPresentation, parsePresentation } from "./presentation"
import { readDeclaredVersions } from "./version-mask"
import { allRows, loadDomainFiles, REPO_ROOT, ROWS_DIR } from "./registry"
import type { Outcome } from "./scenario-run"
import { repoGitReader } from "../remote-import-guard-git-trees"
import { ACCOUNT_CORE_MOVES, moveListProblems, moveTrees, offenderBaseGrowth } from "../remote-import-guard-moves"
import { ADAPTER_OFFENDERS } from "../remote-import-guard-rules"
import { conformanceProblems } from "./conformance"
import { EDITION_GAPS, EDITION_GAPS_PATH, type EditionGap, editionGapAdditionProblems } from "./edition-gaps"
import { loadScenarioRuns, PORT_CONTEXT, runEffectScenarios } from "./conformance-run"
import { SCENARIOS } from "./scenarios"
import { loadBaseScenarioTable } from "./declared-change"
import { GOLDENS_PATH, readBaseInputs } from "./base-inputs"
import { gateChangeSet } from "./outcome-producers"
import type { DiscoveredTool } from "./tool-check"

// The CI entry of the changed-capability gate: bun script/sdk-parity/gate-cli.ts --base <ref> [--body <file>]
// [--summary <file>]. It builds the merge base in a scratch worktree, runs the head's scenario runner on both trees,
// and prints the report; exit 1 on a failure. The merge base shares the head's installed dependencies when bun.lock is
// unchanged and installs its own otherwise.

const arg = (flag: string): string | undefined => {
  const index = process.argv.indexOf(flag)
  return index < 0 ? undefined : process.argv[index + 1]
}
const git = (...args: string[]): string =>
  execFileSync("git", args, { cwd: REPO_ROOT, encoding: "utf8", maxBuffer: 256 << 20 })
const gitReader = repoGitReader(REPO_ROOT)
const show = (ref: string, path: string): string | undefined => showAtRef(REPO_ROOT, ref, path)
const LOOP_CLI = "packages/omo-codex/plugin/components/ulw-loop/src/cli.ts"
const OPENCODE_CLI = "packages/omo-opencode/src/cli/index.ts"

function runSide(tree: string): { outcomes: Record<string, Outcome>; tools: DiscoveredTool[] } {
  const text = execFileSync(
    process.execPath,
    [join(REPO_ROOT, "script/sdk-parity/scenario-run.ts"), "--tree", tree, "--with-tools"],
    {
      cwd: REPO_ROOT,
      encoding: "utf8",
      maxBuffer: 256 << 20,
    },
  )
  return JSON.parse(text) as { outcomes: Record<string, Outcome>; tools: DiscoveredTool[] }
}

const started = Date.now()
stopAtWrongHead(git("rev-parse", "HEAD").trim(), arg("--expect-head"), {
  write: (text) => process.stderr.write(text),
  exit: (code) => process.exit(code),
})
const mergeBase = git("merge-base", arg("--base") ?? "origin/dev", "HEAD").trim()
// A run stopped by a signal skips the finally below, which left the base worktree and its scratch directory behind; the
// handler removes them and exits with the signal's code.
// Idempotent: the signal handler and the finally may both run. prune clears a worktree record left half-created.
// The cleanup is installed before anything is created, so a failure or a signal at any step leaves nothing behind. A
// signal sent to the gate's pid alone is handled only after the synchronous child it is waiting on returns.
let scratch: string | undefined
let removed = false
const removeBaseTree = (): void => {
  if (removed) return
  removed = true
  if (scratch === undefined) return
  try {
    git("worktree", "remove", "--force", join(scratch, "tree"))
  } catch {
    // Not a worktree any more (already removed, or never fully added); prune below clears its record.
  }
  git("worktree", "prune")
  rmSync(scratch, { recursive: true, force: true })
}
for (const [signal, code] of [
  ["SIGINT", 130],
  ["SIGTERM", 143],
  ["SIGHUP", 129],
] as const)
  process.once(signal, () => {
    removeBaseTree()
    process.exit(code)
  })
scratch = mkdtempSync(join(tmpdir(), "sdk-parity-base-"))
const baseTree = join(scratch, "tree")
try {
  git("worktree", "add", "--detach", baseTree, mergeBase)
  const lockMoved = git("diff", "--name-only", mergeBase, "HEAD", "--", "bun.lock").trim() !== ""
  if (lockMoved)
    execFileSync(process.execPath, ["install", "--frozen-lockfile", "--ignore-scripts"], {
      cwd: baseTree,
      stdio: "inherit",
    })
  else prepareBaseTree(REPO_ROOT, baseTree)
  const isolation = [...isolationProblems(baseTree), ...isolationProblems(REPO_ROOT)]
  if (isolation.length > 0) throw new Error(isolation.join("\n"))
  const baseVersions = readDeclaredVersions(baseTree)
  const headVersions = readDeclaredVersions(REPO_ROOT)
  if (headVersions === undefined)
    throw new Error("the head has no packages/omo-native/package.json to read versions from")
  const baseSide = runSide(baseTree)
  // The merge base's own scenario table: both trees run the head's, so only this shows a scenario the head dropped.
  // Only a merge base without the table skips the rule that a scenario's call may not change; a table that exists and
  // does not load fails the check with its error.
  let baseTableProblem: string | undefined
  const baseInputs = readBaseInputs(show, mergeBase)
  const baseScenarios = !baseInputs.scenarioTable
    ? undefined
    : await loadBaseScenarioTable(join(baseTree, "script/sdk-parity/scenarios.ts")).catch((error: unknown) => {
        baseTableProblem = `the merge base's scenario table exists and does not load: ${error instanceof Error ? error.message : String(error)}`
        return []
      })
  const headSide = runSide(REPO_ROOT)
  const comparedMs = Date.now() - started
  const files = loadDomainFiles(ROWS_DIR)
  const rows = allRows(files)
  const unresolvedText = readFileSync(join(REPO_ROOT, UNRESOLVED_PATH), "utf8")
  const baseUnresolvedText = baseInputs.unresolvedText
  const findings = {
    native: nativeArgvInventory(REPO_ROOT, NATIVE_ENTRY_POINTS),
    loop: nativeArgvInventory(REPO_ROOT, [LOOP_CLI]),
    commander: nativeArgvInventory(REPO_ROOT, [OPENCODE_CLI]),
  }
  const closures = capabilityClosures(rows, findings, new ImportGraph(REPO_ROOT))
  const changedFiles = git("diff", "--name-only", mergeBase)
    .split("\n")
    .filter((line) => line !== "")
  const body =
    arg("--body") === undefined ? (process.env.SDK_PARITY_PR_BODY ?? "") : readFileSync(arg("--body") ?? "", "utf8")
  const baseRowFiles = baseInputs.rows
  const base: Side = {
    rows: baseRowFiles === undefined ? undefined : allRows(baseRowFiles),
    tools: baseSide.tools,
    outcomes: baseSide.outcomes,
    unresolved: baseUnresolvedText === undefined ? undefined : (JSON.parse(baseUnresolvedText) as Baseline).entries,
  }
  const unresolved = JSON.parse(unresolvedText) as Baseline
  const goldens = JSON.parse(readFileSync(join(REPO_ROOT, GOLDENS_PATH), "utf8")) as Record<string, Outcome>
  const baseGoldensText = baseInputs.goldensText
  const baseRowsText = baseInputs.presentationText
  const head = { rows, tools: headSide.tools, outcomes: headSide.outcomes, unresolved: unresolved.entries }
  const threadProjection = await checkThreadFold(REPO_ROOT, baseTree, base, head)
  const report = gateReport({
    base,
    head,
    ...(threadProjection ? { threadProjection } : {}),
    scenarios: SCENARIOS,
    closures,
    changedFiles,
    outcomeProducers: gateChangeSet(REPO_ROOT, baseTree),
    body,
    headSha: git("rev-parse", "HEAD").trim(),
    versions: { base: baseVersions, head: headVersions },
    baseScenarios,
    presentation: {
      base: baseRowsText === undefined ? undefined : parsePresentation(baseRowsText),
      head: loadPresentation(),
    },
    goldens: {
      base: baseGoldensText === undefined ? undefined : (JSON.parse(baseGoldensText) as Record<string, Outcome>),
      head: goldens,
    },
  })
  // The checks that read the merge base's tree run here, in the dedicated job that fetches it, and nowhere else: the
  // ordinary test shards have a shallow checkout without the base ref (design 7.4; train review of 6871a012b9).
  const evidence = await runEffectScenarios(rows, await loadScenarioRuns())
  const recorded = baseInputs.offendersText
  const baseFailures = [
    ...conformanceProblems(rows, new Set(unresolved.entries.map((entry) => entry.id)), evidence, PORT_CONTEXT),
    ...offenderBaseGrowth(
      recorded === undefined ? undefined : JSON.parse(recorded),
      ADAPTER_OFFENDERS,
      moveTrees(gitReader, mergeBase, REPO_ROOT),
    ),
    // Required here, never skipped: this job has full history, so an absent move commit fails instead of passing silently.
    ...moveListProblems(ACCOUNT_CORE_MOVES, gitReader),
    ...editionGapAdditionProblems(
      EDITION_GAPS,
      ((text) => (text === undefined ? [] : (JSON.parse(text) as { entries: EditionGap[] }).entries))(
        show(mergeBase, EDITION_GAPS_PATH),
      ),
      new Set((base.unresolved ?? []).map((entry) => entry.id)),
      new Set(unresolved.entries.map((entry) => entry.id)),
    ),
  ]
  const baselineFailures = baselineProblems({
    rows,
    originalText: readFileSync(join(REPO_ROOT, ORIGINAL_PATH), "utf8"),
    pinText: readFileSync(join(REPO_ROOT, PIN_PATH), "utf8"),
    unresolved,
    evidence,
    context: PORT_CONTEXT,
    atBase: {
      originalText: baseInputs.originalText,
      pinText: baseInputs.pinText,
      unresolved: base.unresolved === undefined ? undefined : { version: 1, entries: base.unresolved },
    },
  })
  const failures = [
    ...(baseTableProblem === undefined ? [] : [baseTableProblem]),
    ...report.failures,
    ...baselineFailures,
    ...baseFailures,
    ...goldenProblems(goldens, headSide.outcomes, headVersions),
  ]
  const text = `${renderReport({ ...report, failures })}\nMerge base ${mergeBase.slice(0, 10)}; ${baseScenarios === undefined ? "no scenario table at the merge base" : `${baseScenarios.length} merge-base scenarios bound`}; ${SCENARIOS.length} scenarios on both trees in ${(comparedMs / 1000).toFixed(1)} s; gate total ${((Date.now() - started) / 1000).toFixed(1)} s.\n`
  process.stdout.write(text)
  const summary = arg("--summary") ?? process.env.GITHUB_STEP_SUMMARY
  if (summary !== undefined) appendFileSync(summary, text)
  process.exitCode = failures.length > 0 ? 1 : 0
} finally {
  removeBaseTree()
}
