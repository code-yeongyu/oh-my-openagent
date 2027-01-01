import { dirname } from "node:path"
import { AGREEMENTS_PATH } from "../agreements/types"
import { privateTree } from "../git/private-tree"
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
import { SOUL_PATHS } from "../soul/paths"
import { findLinkedRemovals, planLinkRepair } from "./completion-links"
import { lineMovements } from "./line-movements"
import { noteChanges } from "./link-removals"
import { findLostLines } from "./completion-lost-lines"
import { findProtectedNotes } from "./completion-protected"
import { literalPathspecRunner, readDroppedTrailers } from "./completion-repair"
import { findCommitSecretFailures } from "./completion-secret-scan"
import {
  findFrontmatterFailures,
  isConfinedRepoPath,
  listReflectionChangedPaths,
  type CompletionValidation,
  type CompletionValidationOptions,
} from "./completion-validation"
import type { ReflectionWorktree } from "./worktree"

/** Nothing from a previously validated ledger is an approval. The only durable input is the raw proposal.
 * Tree objects created while screening have no commit or ref. The child and its index remain untouched. */
export async function calculateDream(
  tree: ReflectionWorktree,
  base: string,
  options: CompletionValidationOptions,
): Promise<CompletionValidation> {
  const { dir, exec } = tree
  const run = dreamGit(tree)
  let proposal = options.proposalTipSha
  if (!proposal) {
    const head = (await run(["rev-parse", "--verify", "HEAD"])).trim()
    const dirty = await run(["--no-optional-locks", "status", "--porcelain"])
    // Older validators rewound HEAD to the base, leaving staged fragments
    // between a soft reset and a repair commit. A file-only child cannot do
    // this. Never snapshot those fragments as a fresh proposal.
    if (dirty && head === base && options.child) {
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
    await options.onDreamProposal?.(proposal)
  }
  if (
    !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(proposal) ||
    (await exec.run(["merge-base", "--is-ancestor", base, proposal], { cwd: dir, timeoutMs: 30_000 })).code !== 0
  )
    return { status: "failed", detail: "Dream proposal is not based on the recorded launch SHA" }
  const original = proposal
  const changes = async (tip: string) =>
    (await run(["diff", "--no-renames", "--name-only", "-z", `${base}..${tip}`, "--"])).split("\0").filter(Boolean)
  const paths = await changes(original)
  for (const path of paths) {
    if (!isConfinedRepoPath(tree.parent.dir, path) || path.split("/").includes(".git"))
      return { status: "failed", detail: "Changed path escapes the memory repository" }
    if (path === AGREEMENTS_PATH)
      return {
        status: "failed",
        detail: `Reflection may not modify ${AGREEMENTS_PATH}; agreements change only through the facts lane and /agreements`,
      }
  }
  const dropped = new Map<string, string>()
  for (const path of options.restoredPaths ?? []) dropped.set(path, "the dream previously omitted the note")
  // An earlier version could have committed its repair before checkpointing.
  // Recover its report for unchanged paths only. Changed paths still face every check.
  if (original !== base) {
    const changed = new Set(paths)
    for (const entry of await readDroppedTrailers(exec, dir, base, original))
      if (!changed.has(entry.path)) dropped.set(entry.path, entry.reason)
  }
  const report = () => (dropped.size ? { dropped: [...dropped].map(([path, reason]) => ({ path, reason })) } : {})
  const none = (): CompletionValidation => ({ status: "no_changes", tipSha: base, changedPaths: [], ...report() })
  if (!paths.length) return none()
  const before = await readEntries(run, base)
  const proposed = await readEntries(run, original)
  const bodies = await changedBodies(tree, paths, before, proposed)
  const literal = literalPathspecRunner(exec, dir)
  const movements = lineMovements(bodies.before, bodies.after)
  const aliases = new Map([...movements.moved].map(([from, to]) => [to, from]))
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
        for (const path of removed) {
          patch.set(path, before.get(path))
          const from = aliases.get(path)
          if (from) patch.set(from, before.get(from))
        }
        await replaceEntries(index, patch, base.length)
      }
      if (options.child) {
        const messages = new Set(options.child.messagePaths)
        const skip = paths.filter((path) => messages.has(path))
        const writes = new Map<string, string>()
        for (const path of paths) {
          if (!path.endsWith(".md") || !proposed.get(path)?.startsWith("100")) continue
          const text = bodies.after.get(path) ?? ""
          if (!text && !before.has(path)) skip.push(path)
          const fixed = quoteUnsafeDescription(text)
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
      let changed = options.child ? await changes(candidate) : paths
      const invalid = await findFrontmatterFailures(exec, dir, base, candidate, changed, bodies)
      for (const [path, reason] of await findProtectedNotes(git, base, candidate, "dream")) invalid.set(path, reason)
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
      let result: string
      let linkRepairs: string[]
      for (;;) {
        const byChild = new Set(changed)
        if (!byChild.size) return none()
        const kept = new Set([AGREEMENTS_PATH, ...dropped.keys()])
        const notes = await noteChanges(git, base, candidate, movements.moved)
        const needed = await findLinkedRemovals(exec, dir, base, candidate, kept, notes)
        if (!needed.size) {
          const repairs = await planLinkRepair(literal, base, candidate, kept, notes)
          await writeBodies(index, repairs, proposed, base.length)
          result = (await writeTree()).trim()
          const losses = await findLostLines(git, base, result, SOUL_PATHS, dropped.size > 0, notes.moved)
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
      const tipSha = await finalTip(run, base, original, result, report().dropped ?? [], options.child?.agentId)
      return {
        status: "valid",
        tipSha,
        changedPaths: await listReflectionChangedPaths(exec, dir, base, tipSha),
        dream: { proposalTipSha: original, restoredPaths: [...dropped.keys()] },
        ...report(),
        ...(linkRepairs.length ? { linkRepairs } : {}),
      }
    },
  )
}
