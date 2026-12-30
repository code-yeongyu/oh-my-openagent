# memory-core

`@oh-my-opencode/memory-core` is the harness-neutral agent memory engine: a git-backed markdown store, atomic memory tools, prompt compilation, reflection scheduling, recall search, synchronization and seed content. The public API is the barrel at `src/index.ts`, plus the subpaths in `package.json`.

Adapters provide identity, lifecycle events and tool registration. The Senpi adapter is `packages/omo-senpi/src/components/memory/`; keep adapter-specific behavior there and never import it back.

## Where to look

| Directory | Responsibility |
|-----------|----------------|
| `src/git/` | Git boundary, commits, worktree swaps, recovery of stranded locks and swaps. |
| `src/memfs/` | Path validation, frontmatter, the installed pre-commit hook. |
| `src/tools/` | The `memory` and `memory_apply_patch` operations and their commit path. |
| `src/identity/` | Memory identity and directory layout. `resolveAutoIdentity` is the one entry point for the automatic identity. |
| `src/locks/` | Cross-process locks and process-liveness proofs. |
| `src/journal/`, [`src/facts/`](src/facts/AGENTS.md) | Transcript cursors and the durable fact pipeline. |
| `src/people/`, `src/soul/`, `src/agreements/` | People cards, soul notices, the working-agreement ledger. |
| `src/provenance/`, `src/receipts/`, `src/audit/` | Who a statement came from, the maintenance log, repository checks. |
| `src/reflection/` | Triggers, reservations, worktree runs, completion checks, parking after repeated failures. |
| `src/compile/`, `src/remote-projection/` | Prompt blocks from committed memory; the copy a remote box reads. |
| `src/recall/`, `src/search/` | Automatic recall and explicit search. |
| `src/sync/`, `src/crdt/` | Synchronization, encryption, redaction. |
| `src/retention/` | Pruning runtime files. |
| `src/fs/` | The filesystem boundary for this package. |

## Core rules

- **Stay harness-neutral.** Do not import Senpi, Pi, OpenCode or any adapter. `src/harness-neutrality.test.ts` checks the Senpi and Pi packages, and `script/shared-core-extraction-guard.test.ts` covers the core packages.
- **Use `src/fs/resilient.ts`, not `node:fs`.** It retries interrupted system calls where that is safe. The no-direct-node-fs tests enforce it.
- **Treat the memory repository as transactional.** A write takes the `memory-write` lock, requires a clean repository, validates paths, applies one operation and commits only the affected paths. Do not bypass `GitMemoryRepo`, the locks or the tool entry points.
- **Compile only from a commit.** Prompt compilation reads `HEAD` or an explicit revision. Uncommitted content is not memory.
- **Keep locks separate.** Use the lock for the domain (`memory-write`, `reflection-scheduler`, transcript, `recall-wake`). Do not merge them into one global lock.
- **Never reclaim a lock on age or a guess.** A stranded git lock is removed only when its owner is proven dead. Otherwise report `StrandedGitLockError`, which carries the way out. A manual unlock refuses while any live holder is visible, and re-checks the same lock right before removing it.
- **Recover, do not discard, an interrupted worktree swap.** Every write entry point settles leftovers through `statusAfterSwapRecovery` (#17563). Anything unproven is kept and reported as `StrandedWorktreeSwapError`.
- **Redact before data leaves the machine.** Remote output passes through the redaction layer in `src/sync/`. Never copy raw logs or configuration that may hold secrets into committed memory.
- **Do not swallow failures** from git, locks, merges or reflection.

## Memory files

- Every file needs YAML frontmatter with a non-empty `description`. `read_only: "true"` blocks changes. Files are UTF-8 with LF endings and repository-relative paths.
- Write frontmatter only through `renderMemoryFile`, which quotes what YAML would misread and parses its own output again. Never write an unquoted `description:` by hand.
- `describeFrontmatterViolation` is the shared gate for the pre-commit hook, `validateCompletion` and the one-time legacy repair. Change the rule there, not in one caller.
- The reader keeps unknown keys, so SKILL.md `name` and `version` survive an edit.

## Agreements, people and provenance

- Only the adapter's `/agreements` command (`commitMemoryWrite` with `writer: "human-command"`) may create, reword, acknowledge or drop a `by: human` agreement. The memory tools refuse it (`src/tools/agreements-write-guard.ts`), and the facts pipeline only counts it.
- A reflection or dream run fails if it changes `system/agreements.md` at all, a move or delete included.
- Automation may not remove an agent item that has been counted (`n > 0`), or its count could be reset by deleting and adding it again. At the cap, only the oldest agent item that was never reaffirmed and is not flagged is evicted, and distinct rules are never merged. If no item qualifies, the new one is refused.
- `agreements.enabled: false` still projects the existing ledger, so the person's own items stay visible.
- People cards never store behavioral patterns. A card line starts with `IDENTITY`, `ATTRIBUTE`, `RELATIONSHIP` or `INSTRUCTION`.
- A claim keeps source `user` only when its quote is the user's whole reply to the proposal it approves (`src/provenance/claim.ts`, #10488). A stored memory never carries the user's authority.

## Reflection

- Manual triggers outrank compaction, which outranks step-count triggers.
- Only one active run and one merged pending reservation may exist.
- Keep the state machine pure: `evaluateTransitions`, `reserveTransition`, `completeTransition`.

## QA

```bash
bun test --timeout 20000 packages/memory-core/src/
bun run --cwd packages/memory-core typecheck
```

Run the nearest `*.test.ts` first, then the package suite. Concurrency tests must await an exact state or process event with a bounded timeout; do not add fixed sleeps or retry loops. `src/concurrency/` holds their subprocess fixtures.
