import { dirname } from "node:path"
import { isAgreementFile } from "../memfs/agreement-paths"
import { screenAgreements } from "./completion-agreements"
import { privateTree } from "../git/private-index"
import { isMemoryContentPath } from "../memfs/paths"
import { trimDescription } from "./description-preflight"
import { quoteUnsafeDescription } from "../memfs/quote-description"
import {
  dreamGit,
  changedBodies,
  finalTip,
  readEntries,
  replaceEntries,
  snapshotProposal,
  writeBodies,
} from "./completion-dream-index"
import { findShrunkNotes } from "./completion-shrink"
import { SOUL_PATHS } from "../soul/paths"
import { findLinkedRemovals, planLinkRepair } from "./completion-links"
import { lineMovements } from "./line-movements"
import { noteChanges } from "./link-removals"
import { findLostLines } from "./completion-lost-lines"
import { findProtectedNotes } from "./completion-protected"
import { agreementDrop, literalPathspecRunner, readDroppedTrailers } from "./completion-repair"
import { findCommitSecretFailures } from "./completion-secret-scan"
import {
  findFrontmatterFailures,
  frontmatterBlock,
  isConfinedRepoPath,
  listReflectionChangedPaths,
  type CompletionValidation,
  type CompletionValidationOptions,
} from "./completion-validation"
import type { ReflectionWorktree } from "./worktree"

/** Nothing from a previously validated ledger is an approval. The only durable input is the raw proposal.
 * Tree objects created while screening have no commit or ref. The child and its index remain untouched. */
export async function calculatePrivateProposal(
  tree: ReflectionWorktree,
  base: string,
  options: CompletionValidationOptions,
  finishReflection: () => Promise<CompletionValidation>,
): Promise<CompletionValidation> {
  const kind = options.kind ?? "reflection"
  const { dir, exec } = tree
  const run = dreamGit(tree)
  let proposal = options.proposalTipSha
  if (!proposal) {
    const head = (await run(["rev-parse", "--verify", "HEAD"])).trim()
    const dirty = await run(["--no-optional-locks", "status", "--porcelain"])
    // Older validators rewound HEAD to the base, leaving staged fragments
    // between a soft reset and a repair commit. A file-only child cannot do
    // this. Never snapshot those fragments as a fresh proposal.
    if (kind === "dream" && dirty && head === base && options.child) {
      const git = (args: string[]) => exec.run(args, { cwd: dir, timeoutMs: 30_000 })
      const prior = await git(["rev-parse", "--verify", "-q", "ORIG_HEAD"])
      if (
        prior.code === 0 &&
        prior.stdout.trim() !== head &&
        (await git(["diff", "--cached", "--quiet", base, "--"])).code !== 0
      )
        return { status: "failed", detail: "An interrupted earlier repair left an incomplete dream proposal" }
    }
    if (dirty && !options.child) return { status: "dirty_uncommitted", detail: dirty }
    proposal = dirty && options.child ? await snapshotProposal(tree, run, head, options.child.message) : head
    await options.onProposal?.(proposal)
  }
  if (
    !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(proposal) ||
    (await exec.run(["merge-base", "--is-ancestor", base, proposal], { cwd: dir, timeoutMs: 30_000 })).code !== 0
  )
    return {
      status: "failed",
      detail:
        kind === "dream"
          ? "Dream proposal is not based on the recorded launch SHA"
          : "Reflection branch is not based on the recorded launch SHA",
    }
  const rawTip = proposal
  const changes = async (tip: string) =>
    (await run(["diff", "--no-renames", "--name-only", "-z", base, tip, "--"])).split("\0").filter(Boolean)
  const rawPaths = await changes(rawTip)
  for (const path of rawPaths) {
    if (!isConfinedRepoPath(tree.parent.dir, path) || path.split("/").includes(".git"))
      return { status: "failed", detail: "Changed path escapes the memory repository" }
  }
  const {
    before,
    proposal: original,
    refused,
    finalCopies,
  } = await screenAgreements(tree, run, base, rawTip, rawPaths, options)
  if (!refused && kind === "reflection") {
    const finished = await finishReflection()
    if (finished.status !== "valid") return finished
    if (finished.tipSha === rawTip || !(await finalCopies(finished.tipSha, true)).length) return finished
    // A repair commit would publish a copy. Rebuild from the unmodified proposal.
    await options.onAgreementRefusal?.(rawTip)
  }
  const literal = literalPathspecRunner(exec, dir)
  const paths = refused ? await changes(original) : rawPaths
  const dropped = new Map<string, string>()
  if (refused || kind === "reflection") dropped.set(agreementDrop.path, agreementDrop.reason)
  for (const path of options.restoredPaths ?? [])
    if (!isAgreementFile(path)) dropped.set(path, "the dream previously omitted the note")
  if (rawTip !== base) {
    const changedPaths = new Set(rawPaths)
    for (const entry of await readDroppedTrailers(exec, dir, base, rawTip))
      if (!changedPaths.has(entry.path) && !isAgreementFile(entry.path)) dropped.set(entry.path, entry.reason)
  }
  // Refusing a ledger operation is reported, but it never restores an ordinary note.
  const restoredNotes = () => [...dropped.keys()].filter((path) => !isAgreementFile(path))
  const report = () => {
    const entries = [...dropped].map(([path, reason]) => ({ path, reason }))
    return entries.length ? { dropped: entries } : {}
  }
  const none = (): CompletionValidation => ({ status: "no_changes", tipSha: base, changedPaths: [], ...report() })
  if (!paths.length) return none()
  const proposed = await readEntries(run, original)
  const bodies = await changedBodies(tree, paths, before, proposed)
  const movements = lineMovements(bodies.before, bodies.after)
  const raw = (argv: readonly string[], stdin?: string) => exec.run(argv, { cwd: dir, timeoutMs: 30_000, stdin })
  const git = async (argv: readonly string[], stdin?: string) => {
    const result = await raw(argv, stdin)
    if (result.code !== 0) throw new Error(result.stderr.trim() || "Cannot read dream tree")
    return result
  }
  return privateTree(
    dirname(tree.commonConfigPath),
    run,
    original,
    async (index, writeTree): Promise<CompletionValidation> => {
      const restore = async (removed: Iterable<string>) => {
        const patch = new Map<string, string | undefined>()
        for (const path of removed) patch.set(path, before.get(path))
        await replaceEntries(index, patch, base.length)
      }
      if (options.child || (kind === "reflection" && options.prepareReflection)) {
        const messages = new Set(options.child?.messagePaths)
        const skip = paths.filter((path) => messages.has(path))
        const writes = new Map<string, string>()
        for (const path of paths) {
          if (!path.endsWith(".md") || !proposed.get(path)?.startsWith("100")) continue
          const text = bodies.after.get(path) ?? ""
          if (!text && !before.has(path)) skip.push(path)
          let fixed = options.child ? quoteUnsafeDescription(text) : undefined
          if (
            kind === "reflection" &&
            isMemoryContentPath(path) &&
            frontmatterBlock(bodies.before.get(path) ?? "") !== frontmatterBlock(fixed ?? text)
          )
            fixed = trimDescription(fixed ?? text)?.rendered ?? fixed
          if (fixed !== undefined) {
            writes.set(path, fixed)
            bodies.after.set(path, fixed)
          }
        }
        await restore(skip)
        await writeBodies(index, writes, proposed, base.length)
      }
      let candidate = (await writeTree()).trim()
      // Without child edits the private index still contains exactly the proposal.
      let changed = options.child || options.prepareReflection ? await changes(candidate) : paths
      const invalid = await findFrontmatterFailures(exec, dir, base, candidate, changed, bodies)
      for (const [path, reason] of await findProtectedNotes(git, base, candidate, kind)) invalid.set(path, reason)
      for (const { path, detail } of await findCommitSecretFailures(raw, candidate, base)) invalid.set(path, detail)
      movements.keepRoutes(invalid)
      for (const [path, reason] of invalid) dropped.set(path, reason)
      if (invalid.size) {
        await restore(invalid.keys())
        candidate = (await writeTree()).trim()
        changed = await changes(candidate)
      }
      // Count the tree with links repaired. If a note goes back, plan links again
      // from the untouched candidate, since their old destination may now survive.
      const omitted = new Set<string>()
      let result: string
      let linkRepairs: string[]
      for (;;) {
        const byChild = new Set(changed)
        if (!byChild.size) return none()
        const kept = new Set([...restoredNotes(), ...omitted])
        const notes = await noteChanges(git, base, candidate, movements.moved)
        const needed = await findLinkedRemovals(exec, dir, base, candidate, kept, notes)
        if (!needed.size) {
          const repairs = await planLinkRepair(literal, base, candidate, kept, notes)
          await writeBodies(index, repairs, proposed, base.length)
          result = (await writeTree()).trim()
          const copies = await finalCopies(result)
          if (copies.length) {
            if (!dropped.has(agreementDrop.path)) await options.onAgreementRefusal?.(rawTip)
            dropped.set(agreementDrop.path, agreementDrop.reason)
            for (const path of copies) omitted.add(path)
            await index(["read-tree", candidate])
            await restore(copies)
            candidate = (await writeTree()).trim()
            changed = await changes(candidate)
            continue
          }
          const losses = await findLostLines(
            git,
            base,
            result,
            SOUL_PATHS,
            restoredNotes().length > 0,
            notes.moved,
            kind,
          )
          if (kind === "reflection")
            for (const [path, reason] of await findShrunkNotes(git, base, result)) losses.set(path, reason)
          if (!losses.size) {
            linkRepairs = [...repairs.keys()].filter((path) => !byChild.has(path)).sort()
            break
          }
          if (repairs.size) await index(["read-tree", candidate])
          for (const [path, reason] of losses) needed.set(path, reason)
        }
        movements.keepRoutes(needed)
        const previous = dropped.size
        for (const [path, reason] of needed) dropped.set(path, reason)
        await restore(needed.keys())
        const next = (await writeTree()).trim()
        if (next === candidate && previous === dropped.size) throw new Error("Cannot restore a protected dream entry")
        candidate = next
        changed = await changes(candidate)
      }
      const tipSha = await finalTip(run, base, rawTip, result, report().dropped ?? [], kind, options.child?.agentId)
      return {
        status: "valid",
        tipSha,
        changedPaths: await listReflectionChangedPaths(exec, dir, base, tipSha),
        ...(kind === "dream" ? { dream: { proposalTipSha: rawTip, restoredPaths: restoredNotes() } } : {}),
        ...report(),
        ...(linkRepairs.length ? { linkRepairs } : {}),
      }
    },
  )
}
