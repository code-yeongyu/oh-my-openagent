# memory component

Persistent agent memory for omo-senpi: a git-backed memory repository per identity, the `memory` tool, prompt projection, recall, facts extraction, reflection and dreams. It is a thin adapter over `@oh-my-opencode/memory-core`, which is harness-neutral and must not import Senpi.

Deeper guides: `kibitzer/AGENTS.md` (recall judge), `worker/AGENTS.md` (reflection and dream children), `commands/AGENTS.md` (slash commands), `palace/AGENTS.md` (HTML viewer). Most modules open with a header comment that states their contract; read it before you change the module.

## Attribution

The memory architecture - the git-backed memory filesystem, the memory tool semantics, and background reflection - is inspired by [letta-code](https://github.com/letta-ai/letta-code), which is Apache-2.0 licensed (Copyright 2025, Letta authors). This component is an independent reimplementation written against the observable behavior of letta-code@a75f4d93e; no letta-code source was copied. "Letta" and "Letta Code" are trademarks of Letta, Inc., referenced only to describe origin.

The working-agreement ledger with violation counting (`system/agreements.md`, #10780) is a design inspired by [dinobot](https://github.com/dinobot-labs/dinobot) by roach, licensed PolyForm Noncommercial 1.0.0. No dinobot code, tests or prompt text were used; it is an independent implementation for OmO's architecture written from a concept description only.

## Where to look

| Path | Purpose |
|------|---------|
| `index.ts` | Component factory: capability checks, enablement latch, session handlers, shutdown order. |
| `session-binding.ts` / `identity-adoption.ts` / `binding.ts` | Which identity a session binds to, and the binding entry it records. |
| `wiring.ts` / `wiring-static.ts` / `wiring-runtime.ts` | Registration surface and per-identity runtime assembly. |
| `identity-runtime.ts` | Reflection reservation store, worker runner and lazy OS sandbox for one identity. |
| `transient-*.ts` | Run routing for one-shot sessions and the sweep that reclaims it. |
| `prompt.ts` / `projection-pin.ts` / `projection-expiry.ts` / `prompt-notice.ts` | Compiled memory block, its session pin, and the late `<memory_notice>` message. |
| `tools.ts` | The single `memory` tool. Codex-style patches are its `apply_patch` operation, not a second tool. |
| `journal-*.ts` / `trigger-wiring.ts` / `reflection-run-id.ts` | Transcript journals and reflection triggers. |
| `dream-*.ts` | Dream triggers, gates and conversation selection. |
| `facts-*.ts` / `user-activity.ts` | Facts queue, extractor child, run directories and failure ledger. |
| `recall-*.ts` / `kibitzer/` | Candidate collection, the recall judge, and nudge delivery. |
| `project-*.ts` | Notes of a child project the session touched (#10044): recall, nudge and read grants. |
| `guard.ts` / `policy-guard.ts` | Soft and hard cross-identity access guards. |
| `sandbox*.ts` | Seatbelt/bwrap transforms for reflection and dream children. |
| `sync-*.ts` | End-to-end encrypted memory sync between the account's devices, and its RPC surface. |
| `memory-maintenance.ts` / `memory-retention-pass.ts` | Background packing and runtime retention. |
| `soul-notice.ts` / `agreement-notice.ts` / `memory-notice-wiring.ts` | Notices for the person that never enter model context. |
| `status*.ts` / `memory-rpc-*.ts` | Footer line, and the `omo.memory.updated` push and `omo.memory.status` pull. A host without `pi.rpc` is a silent no-op, and pushes are built only after an RPC client subscribes. |

## Identity and storage

- `OMO_MEMORY_HOME` overrides the memory root, which defaults to `~/.omo/memory` (memory-core `identity/layout.ts`).
- Resolve the identity from the session's own cwd as the host reports it, never from the host process directory. One shared host serves sessions from many workspaces (#8556).
- A session's recorded binding wins over config resolution, and a divergence is an `info` rebind. The bind fails closed only when `memory.agent` explicitly names another identity, or when the recorded repository cannot be reproduced under the current memory root.
- `memory.auto_identity: "git"` maps a linked worktree onto its main checkout. The default `"path"` hashes the checkout path (#9659).
- `repo/` is the only discriminator between durable and transient identities. A headless session or a task child whose identity owns no `repo/` runs under `<memory>/transient-runs/<token>/agents/<id>`.
- `session_shutdown` removes a transient run root unless it grew a `repo/`. The sweep later promotes such a root into `agents/<id>` and never overwrites an existing target.
- The sweep touches a transient run root only after 24 h without activity, and never while the pid in its token is alive.
- The sweep never deletes anything that owns a `repo/`, and it creates nothing. It runs once per memory root per 24 h in an engine process, after the session open that claimed it. A shutdown before it starts returns the claim only when no other registration still holds that root (#12900).
- The agent directory granted to a reflection child comes from the engine (`ExtensionContext.agentDir`), is resolved once, and is pinned under every `AGENT_DIR_ENV_NAMES` entry. An unpinned child re-resolves a directory the sandbox never granted and dies on the credential lock (#8595).
- `memory.enabled` latches at session start. A config reload only tells the user that a restart is required.

## Prompt projection

- The block and its pressure line compile at the session's pinned revision, never at HEAD, so a memory commit during a session cannot change the system prompt and break the provider cache (#8470).
- A repin happens only after a new compaction, on `/recompile`, or when the pinned commit no longer resolves. A fork ignores the parent's copied pin and pins fresh.
- Changes after the pin reach the model as one `<memory_notice>` line, each announced once. Commits whose `Omo-Session` trailer is this session are left out.
- Frontmatter `expires` is evaluated at the pin instant, never at the turn's clock (#11450). A block that expires during the session is announced once and leaves the prompt at the next repin.
- `<memory_notice>` carries session-volatile lines only and is omitted when it has none. Standing facts belong in memory-core's compiled block.
- Count compacted messages from the latest compaction's `firstKeptEntryId`, never from `getBranch().length`.
- Prompt handlers also run for previews. A preview must compose the same bytes as the real turn and record nothing: no pin, no notice, no recall drain.
- Registration order is load-bearing: the projection handler, then recall, then the Kibitzer hooks. The projection handler is the only writer of `systemPrompt`. It composes with the host's prompt by adding, updating or removing only the marked memory block, and never replaces the rest.

## Access guards

- Both guards judge structurally: anything inside `agents/` or `transient-runs/` but outside the bound run's own root is denied. Do not make the verdict depend on listing sibling identities; that cost grows with every identity on disk (#7765, #8412).
- `policy-guard.ts` is the enforcement layer when the host has `registerFilesystemPolicy`. Without it only the `guard.ts` tool hook applies, and that hook merely advises on bash commands.
- The only cross-identity exception is reading the committed notes of a project that the project-scope resolver found in the session's working tree (`project-memory-grants.ts`). Writes, enumeration, `.git` and `system/` of that project stay denied.
- An unbound session is denied both memory areas by the filesystem policy.

## Facts extraction

- Binding a session recovers old run artifacts but starts no model child. Extraction launches on a settle, and only after accepted user input in this engine run (`user-activity.ts`).
- Shutdown queues the final transcript delta and launches nothing. The next session's first eligible settle launches what is still queued.
- The model is `memory.facts.model`, else an explicitly configured `quick` category, else the session model. Never fall back to the built-in chain or the registry. With no usable model the run is skipped with one warning.
- The child records facts through member-scoped tools and never touches git. The parent applies the batch as one commit under the `memory-write` lock.
- Write the failure record before `final.json` or `abandoned.json`. The reverse order loses the failure count and relaunches the batch forever.
- The failure id is the ledger's `batchId`, never the run directory name, because retention can free a run name for reuse.
- An unreadable `failures.json` refuses the launch. It must never degrade to "no failures recorded".
- An entry in backoff blocks later entries of its own conversation; a parked one does not (#10918). `/facts retry` is the only way to unpark.
- Reservation and pruning share `facts-runs.lock`. Pruning skips a run whose finalize lock is busy, always keeps the newest terminal run, and deletes renamed tombstones only after releasing the locks.
- Ordinary batches stay under `MAX_FACTS_PAYLOAD_BYTES`. One larger entry may run alone, complete and never truncated, within the limits in `facts-oversized-budget.ts`; any overflow, compaction or model swap fails that run and keeps the queue (#8984).

## Reflection, dreams and shutdown

- Automatic triggers evaluate only on a successful settle. A compaction sets a flag that the next successful settle consumes.
- Mint reflection run ids with `reflection-run-id.ts`, inside the scheduler lock. A per-process counter reuses retired ids, whose durable completion records then collide and block launches permanently.
- Failed automatic reflections back off from 5 s to 5 min. They park after 3 consecutive non-retryable or 6 retryable failures and probe every 6 h (memory-core `reflection/park.ts`). Manual `/reflect` and manual `/dream` bypass the park.
- Idle and shutdown dreams respect `min_hours_between` and an unreflected-volume floor. Pressure dreams use their own one-hour spacing and never queue behind a running reflection (#15054).
- Pending reflection captures are bounded by `REFLECTION_PENDING_MAX_CONVERSATIONS` and `REFLECTION_PENDING_MAX_BYTES` in memory-core. Eviction drops whole conversations and leaves their journal cursors retryable.
- `SESSION_SHUTDOWN_DRAIN_BUDGET_MS` (1500 ms) stays below senpi's default handler limits; `shutdown-drain.test.ts` reads those defaults from the installed senpi. It is a constant, not a setting.
- The journal flush runs first in the shutdown handler, before any cleanup await. A skipped flush is transcript loss and logs at error level.
- Later cleanups are raced against the same deadline. One that loses keeps running detached, so its leases and locks are still released.
- Reflection branches merge into the memory repository with `--no-ff` (memory-core `reflection/worktree-integration-merge.ts`; `git/repo-worktrees.ts` has the same default).
- Reflection and dream children go through `sandbox.ts` (`memory.reflection.sandbox`). The in-process Kibitzer and facts children do not.

## Notices and usage

- Soul edits (`SOUL_PATHS`: `system/persona.md`, `system/identity.md`, `system/boundaries.md`) and flagged agreements surface through `appendEntry`. Never use `sendMessage` for them, because senpi turns it into user-role model context.
- Save-nudge detection keys on commit trailers (`Omo-Writer`, `Omo-Session`, `Omo-Turn`), never on the git author.
- `read-classifier-wiring.ts` labels reads of bound identity files as `memory`. It excludes `.git` and symlinks that leave the repo, and it is skipped on hosts without `registerReadClassifier`.
- `skills-scope.ts` returns a `{ path, scope }` entry only when the event carries `scopedEntries: true`. An older host treats the object as a path string and aborts session start.

## Deliberate divergences from letta-code@a75f4d93e

- Letta Cloud features are out: shared repositories, server secrets, `.af` import/export and vector search. Local search is text-only.
- Executables under `mods/` in a memory repo are never loaded, because trusted code in memory widens the attack surface.
- There is no A/B reflection arena, no channel routing, no `/reflect --auto` selector and no onboarding personality.
- There is no mid-conversation `<memory_update>` for particular models. The session pin above applies to every model.
- Recall is a resident judge that delivers nudges. There is no injection at bootstrap and no direct lexical injection.
- The reflection sandbox defaults to `auto` instead of letta's fail-closed `required`, so hosts without Seatbelt or bwrap still reflect. `required` restores letta's behavior.
- Block-scalar frontmatter descriptions are rejected; `kind` and `aliases` are an omo addition for people cards.
- `str_replace` changes the first occurrence only, matching letta's behavior.
- The message store is senpi's session JSONL, and `reflection.trigger.step_count` keeps letta's default of 25.

## Commands

```bash
bun test packages/omo-senpi/src/components/memory
bun check --no-script --all -p packages/omo-senpi/tsconfig.json
```
