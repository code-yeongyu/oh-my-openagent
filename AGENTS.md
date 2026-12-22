# oh-my-openagent (OmO)

> **HOLD THE FUCK UP. THIS ENTIRE GODDAMN CODEBASE IS BEING RIPPED APART AND REBUILT RIGHT NOW. A MASSIVE MULTI-HARNESS AGENT OS REFACTOR IS IN PROGRESS — WE ARE RESTRUCTURING EVERYTHING TO SUPPORT MULTIPLE AGENT HARNESSES (OPENCODE, CODEX, PI, AND OTHERS). DO NOT TRUST THE STRUCTURE BELOW AS STABLE. READ THE [ROADMAP](./ROADMAP.md) BEFORE YOU TOUCH ANYTHING OR SO HELP ME GOD.**

## STOP. QA IS MANDATORY. NON-NEGOTIABLE. EVERY SINGLE TIME YOU TOUCH AN OPENCODE-, CODEX-, OR SENPI-CONNECTED COMPONENT.

> **IF YOUR CHANGE TOUCHES ANYTHING WIRED INTO OPENCODE, INTO THE CODEX LIGHT EDITION, OR INTO THE SENPI ADAPTER, YOU MUST QA IT. ALWAYS. EVERY SINGLE TIME. NO EXCEPTIONS. THERE IS NO "TOO SMALL TO SKIP". THERE IS NO "IT OBVIOUSLY WORKS".**

**"It typechecks" is NOT QA. "`bun test` is green" is NOT QA.** YOU MUST DRIVE THE REAL HARNESS, and then **YOU MUST WRITE THE EVIDENCE TO DISK.** If there is no evidence file, **the QA DID NOT HAPPEN**, and **YOU ARE NOT ALLOWED TO COMMIT OR PUSH.**

This is repeated on purpose, because it is the single most ignored rule in this repo. **CHANGE A HOOK, A TOOL, AN AGENT, A FEATURE, A CONFIG SCHEMA, AN MCP, A CLI COMMAND, AN INSTALLER, A PROMPT, OR ANYTHING ELSE THAT REACHES OPENCODE, CODEX, OR SENPI, THEN: RUN QA, THEN RECORD EVIDENCE.** Always. Every time. No exceptions.

### OPENCODE side (`packages/omo-opencode/`): ALWAYS run the `opencode-qa` skill

1. **ALWAYS RUN THE `opencode-qa` SKILL** (`.agents/skills/opencode-qa/`) to map the EXPECTED IMPACT and the FULL CHANGE SCOPE of your edit BEFORE and AFTER. Pick the right case: CLI (`opencode run --format json`), server + SSE hook proof, TUI smoke, or DB inspection.
2. **ISOLATE EVERYTHING.** Any QA that SPAWNS opencode MUST run in an isolated XDG sandbox (`XDG_DATA_HOME` / `XDG_CONFIG_HOME` / `XDG_STATE_HOME` / `XDG_CACHE_HOME` pointed at temp dirs). The bundled scripts already do this. **NEVER pollute the real `~/.local/share/opencode/opencode.db`.** PROVE isolation by comparing `SELECT count(*) FROM session` before and after.
3. **USE tmux** for the TUI smoke (`scripts/tui-smoke.sh`) and for any interactive driving. tmux is for SMOKE (did it boot, render, accept a key); assert REAL behavior via `opencode run --format json` or the server API + SSE.
4. **PROVE THE HOOK FIRED.** If you changed a lifecycle hook, prove the matching event hit the wire (`scripts/sse-hook-probe.sh --event <name>`). Seeing the event proves the hook would fire.

### CODEX side (`packages/omo-codex/`): ALWAYS run the `codex-qa` skill

1. **ALWAYS RUN THE `codex-qa` SKILL** (`.agents/skills/codex-qa/`) to map the EXPECTED IMPACT and the FULL CHANGE SCOPE of your edit BEFORE and AFTER. It exercises ONLY our plugin in strict isolation — an isolated `CODEX_HOME` + a LOCAL mock model (no real API call) — so the real `~/.codex` is NEVER read or written. NEVER QA against your real `~/.codex`; NEVER the published package.
2. **PROVE THE HOOK FIRED, FIRST-PARTY.** The skill drives the real `codex app-server` and asserts `hook/started` / `hook/completed` notifications for our components (`scripts/app-server-drive.sh --plugin`). Deterministic per-component checks: `scripts/hook-unit-probe.sh`. Installer + `config.toml` landing: `scripts/install-verify.sh`. tmux TUI smoke: `scripts/tui-smoke.sh`. Each script ships a `--self-test`.
3. **RUN THE CODEX GATE:** `bun run test:codex` (installer + config migration + plugin component suite). This is the hermetic UNIT gate; it does NOT prove a live session — the `codex-qa` skill does.
4. **CONFIRM THE REAL `~/.codex/config.toml` WAS NOT TOUCHED** — every `codex-qa` script asserts this automatically (shasum before/after).

### SENPI side (`packages/omo-senpi/`, `packages/senpi-task/`): ALWAYS run the `senpi-qa` skill

1. **ALWAYS RUN THE `senpi-qa` SKILL** (`.agents/skills/senpi-qa/`) to map the EXPECTED IMPACT and the FULL CHANGE SCOPE of your edit BEFORE and AFTER. It drives the REAL `senpi` binary through the drivers in `packages/omo-senpi/scripts/qa/`, which build their own isolated `SENPI_CODING_AGENT_DIR` and IGNORE a caller-provided one, so the real `~/.senpi/agent` is NEVER written.
2. **RESOLVE THE EVIDENCE DIRECTORY WITH THE SKILL'S SCRIPT.** `node .agents/skills/senpi-qa/scripts/resolve-evidence-dir.mjs --repo-root "$(git rev-parse --show-toplevel)" --slug <YYYYMMDD>-<short-slug>` is the ONLY sanctioned way to pick the path. It returns an absolute path under `.omo/evidence/omo-senpi-adapter/<slug>/`, creates nothing, and rejects traversal, separators, absolute paths, and stray roots such as `local-ignore/qa-evidence`.
3. **RUN THE SENPI GATE:** `bun check --no-script --all -p packages/omo-senpi/tsconfig.json` then `bun run test:senpi`. This is the hermetic UNIT gate; it does NOT prove a live session — the `senpi-qa` skill does.
4. **CONFIRM THE REAL `~/.senpi/agent` WAS NOT TOUCHED** — record the live driver's `realSenpiUntouched` / changed-path fields and isolated agent-dir path. A whole-directory digest is supporting evidence only because live debug/cache files may change. A driver reporting `SKIP` because the `senpi` binary is absent is NOT a pass; say so in the evidence.

### EVIDENCE: write it under `.omo/evidence/` (local, NEVER committed) or it DID NOT HAPPEN

**WRITE EVERY QA ARTIFACT TO `.omo/evidence/<YYYYMMDD>-<short-slug>/`** (one subfolder per change, keep it ORGANIZED). Live Senpi QA is the one scoped exception: it goes under `.omo/evidence/omo-senpi-adapter/<slug>/`, resolved by the `senpi-qa` skill's script. **THE EVIDENCE FILES STAY LOCAL.** `.omo/evidence/` is gitignored and `script/tracked-evidence-paths-audit.test.ts` fails the build the moment any evidence path is tracked (#8703): never `git add -f` an evidence file, and never invent another capture root inside the worktree (`.qa-evidence/`, `qa-evidence/`, a RED/GREEN `.txt` next to the sources). What reaches the reviewer is the **QA & Evidence section of the PR body**: the four items below, the decisive sanitized excerpt of each capture (the RED failure line, the GREEN pass count, the driver's final JSON, the isolation proof), and one `sha256sum <artifact>` line per local evidence file so the summary is checkable against the file that produced it. For EVERY change you MUST record reviewer-readable plain files locally and summarize them there:
- **WHAT WAS TESTED:** the command or manual action, the surface driven, and the behavior it was meant to prove.
- **WHAT WAS OBSERVED:** the before/after or new behavior, isolation proof such as unchanged session counts, and the artifact path for the exact captured output.
- **WHY IT IS ENOUGH:** how the evidence covers the intended behavior and remaining regression risk.
- **WHAT WAS OMITTED:** redact or summarize raw secret-bearing logs, env dumps, tokens, auth headers, and private credentials instead of copying them.

**NO EVIDENCE FILE == NO QA == NO COMMIT == NO PUSH.** ALWAYS. EVERY TIME. NO EXCEPTIONS. **AND AN EVIDENCE FILE INSIDE THE COMMIT == A REJECTED PR.**

## MANDATORY CHANGE-EXECUTION PROTOCOL. EVERY USER-ORDERED PATCH FOLLOWS THIS. NO EXCEPTIONS.

> **THE MOMENT A TASK REQUIRES PRODUCING A PATCH THAT MODIFIES THIS REPOSITORY, AND THE USER HAS EXPLICITLY INSTRUCTED THAT MODIFICATION, THIS PROTOCOL IS LAW. IT IS NOT A SUGGESTION. IT IS NOT OPTIONAL. THERE IS NO "TOO SMALL TO BOTHER", NO "JUST THIS ONCE", NO "I ALREADY KNOW THE CODEBASE". YOU RUN EVERY STEP, IN ORDER, EVERY SINGLE TIME.**

1. **EXPLORE.** MAP the code you are about to touch BEFORE editing a single line: read the real files, trace the call paths, measure the blast radius. NEVER patch from memory.
2. **MAKE A PLAN.** Write the full plan down BEFORE the first edit: every file, every change, the verification for each. NO PLAN ON DISK MEANS YOU DO NOT START.
3. **ADD TODOS IN ULTRA-DETAIL.** Mirror EVERY atomic step of the plan into the todo list: one todo per edit-plus-verification unit. Vague todos like "implement feature" are FORBIDDEN.
4. **MAKE A NEW WORKTREE.** ALL implementation happens in a fresh, task-owned git worktree. NEVER edit the main checkout in place, NEVER hand-commit to `dev`.
5. **MAKE A PR AND WORK UNTIL IT GETS MERGED.** Open a reviewer-readable PR and STAY ON IT until it is MERGED: fix CI, answer review, re-run QA, resolve conflicts with the `git` skill. AN UNMERGED PR IS UNFINISHED WORK.
6. **SET A GOAL AND RUN THE ULW LOOP.** Register the goal with binding success criteria and drive the work through the `ulw-loop`: evidence-bound, reproduce-first, real-surface QA. "IT SHOULD WORK" IS NOT EVIDENCE.
7. **MANAGE THE TODO LIST OBSESSIVELY.** Mark a step in progress the instant it begins, done the instant it finishes, append new steps the moment they surface. THE TODO LIST NEVER LAGS REALITY. EVER.

## DEFAULT WORKFLOW — how to take on any task

Unless the user EXPLICITLY says otherwise, or the task is an urgent must-fix-now hotfix, deliver every change through the **`work-with-pr`** skill: it works in an isolated git worktree, implements with evidence-bound manual QA, opens a reviewer-readable English PR (what changed, why, observed behavior, QA/evidence, residual risk), runs the verification loop, and merges. Do NOT hand-commit normal work straight to `dev`.

- **QA is the evidence gate, scoped to what you touched.** A change under `packages/omo-opencode/` MUST run the **`opencode-qa`** skill; a change under `packages/omo-codex/` (lazycodex) MUST run the **`codex-qa`** skill; a change under `packages/omo-senpi/` or `packages/senpi-task/` MUST run the **`senpi-qa`** skill (see the QA section above for each). Run the matching skill, and treat its captured output (written under the gitignored `.omo/evidence/`, summarized in the PR body, never committed) as the QA evidence `work-with-pr` requires. A change touching more than one runs each.
- **Conflicts → `git` skill.** If the worktree branch conflicts with its base, resolve it with the **`git`** skill (`packages/shared-skills/skills/git/`), then re-run the scoped QA. Never hand-resolve by force-pushing shared history.
- **Merge → merge commit, ALWAYS.** Land the PR with a merge commit per **PR MERGE POLICY** below. NEVER squash-merge or rebase-merge, even if a generic workflow, skill, or GitHub default suggests it.

## OVERVIEW

OmO is one product with an edition per agent harness. The editions share the Core packages and ship from this repository.

| Edition | Runs in | Source | Published as |
|---------|---------|--------|--------------|
| Ultimate | OpenCode plugin | [`packages/omo-opencode/`](packages/omo-opencode/src/AGENTS.md) | npm `oh-my-opencode`; `oh-my-openagent` is a thin forwarder pinned to the same version |
| Light (lazycodex) | OpenAI Codex CLI | [`packages/omo-codex/`](packages/omo-codex/AGENTS.md) | npm `lazycodex-ai`, plus the Codex marketplace repository `code-yeongyu/lazycodex` |
| Native | Senpi engine | [`packages/omo-senpi/`](packages/omo-senpi/AGENTS.md) (extension), [`packages/senpi-task/`](packages/senpi-task/AGENTS.md) (task engine), [`packages/omo-native/`](packages/omo-native/AGENTS.md) (launcher) | npm `omo-ai`, which owns the `omo` command |

- There is no root `src/`. `bun run build` bundles `packages/omo-opencode/src/index.ts` into the root `dist/`.
- The root package's bin aliases are `oh-my-opencode`, `oh-my-openagent`, `omo-agent-toolkit`, `lazycodex` and `lazycodex-ai`. It must not claim `omo`; `script/bin-map.test.ts` enforces this.
- Bare `lazycodex` is a bin alias and a GitHub repository, not an npm package. The Codex marketplace is named `sisyphuslabs`, never `lazycodex`.

## STRUCTURE

| Path | Contents |
|------|----------|
| `packages/` | All workspaces, in layers: Skills, Core, MCP servers, adapters. The package list and boundary rules are in [`packages/AGENTS.md`](packages/AGENTS.md). |
| `crates/` | Rust engines for computer use and small native helpers |
| `bin/`, `postinstall.mjs` | The published launcher shim and its install check. See [`bin/AGENTS.md`](bin/AGENTS.md). |
| `script/` | Bun and TypeScript build, release, CI and QA automation. See [`script/AGENTS.md`](script/AGENTS.md). |
| `scripts/` | Plain Node ESM helpers for third-party notices and review evidence. See [`scripts/AGENTS.md`](scripts/AGENTS.md). |
| `specs/tla/` | Formal models checked by the `review-evidence.yml` workflow |
| `docs/` | User and contributor documentation; `docs/` changes can deploy the website. See [`docs/AGENTS.md`](docs/AGENTS.md). |
| `assets/` | Generated JSON schemas. See [`assets/AGENTS.md`](assets/AGENTS.md). |
| `tests/`, `test-support/` | Cross-package invariants and shared test helpers. See [`tests/AGENTS.md`](tests/AGENTS.md). |
| `changes/unreleased/` | Changelog fragments; see CHANGELOG FRAGMENTS below |
| `.agents/`, `.opencode/` | Project skills and commands. See [`.agents/AGENTS.md`](.agents/AGENTS.md). |
| `.omo/` | Agent workspace. Only `rules/`, `fixtures/` and `init-deep.json` are tracked; plans, evidence and state stay local. |

## INITIALIZATION FLOW

The OpenCode plugin starts in `serverPlugin` in `packages/omo-opencode/src/testing/create-plugin-module.ts`, which is production code despite its directory. The ordering rules for its stages are in [`packages/omo-opencode/src/testing/AGENTS.md`](packages/omo-opencode/src/testing/AGENTS.md).

## CONFIG

One file, `omo.json` or `omo.jsonc`, configures every edition. The user layer is `~/.omo/`, and project layers are `<dir>/.omo/` from the working directory upward, nearest winning. Within the merged result, a harness block (`[opencode]`, `[native]` or `[codex]`; `[senpi]` is the legacy spelling of `[native]`) overrides the shared base, and the selected profile overrides both.

- Schema, layering and merge rules: [`packages/omo-config-core/AGENTS.md`](packages/omo-config-core/AGENTS.md). Keys that only the OpenCode edition reads: [`packages/omo-opencode/src/config/AGENTS.md`](packages/omo-opencode/src/config/AGENTS.md). User reference, including the legacy migrations: [`docs/reference/omo-json.md`](docs/reference/omo-json.md).
- Only the migration engine reads the legacy `oh-my-openagent.json[c]`, `oh-my-opencode.json[c]` and `~/.omo/config.jsonc` files. Do not add another reader.
- `mcp_env_allowlist` and `browser_automation_engine.playwright_mcp_args` are honored only from the user layer, the user's own profile included. Project layers cannot extend them; this is a security boundary.
- The published schema URL, `https://raw.githubusercontent.com/code-yeongyu/oh-my-openagent/dev/assets/omo.schema.json`, describes the last release, not the tip of `dev`.

**Reserved in `~/.omo`:** `desktop/` and `desktop.init-*` belong to the OmO desktop app (its data home: a live SQLite database and worktrees; `OMO_DESKTOP_HOME` is the desktop's variable, code-yeongyu/omo-desktop-app#1829). No omo code may create, reset, archive, flatten, migrate, prune, copy or sync those entries; any code that walks `~/.omo` top-level entries must skip them. A project-scoped path (`<project>/.omo`) is the OmO home when the project directory is `$HOME`, so code that copies, migrates, syncs or walks a project's `.omo` must refuse that case (`legacy-workspace-migration.ts` does) (#9727).

## WHERE TO LOOK

| Task | Location |
|------|----------|
| OpenCode agents, hooks, tools | [`src/agents/`](packages/omo-opencode/src/agents/AGENTS.md), [`src/hooks/`](packages/omo-opencode/src/hooks/AGENTS.md), [`src/tools/`](packages/omo-opencode/src/tools/AGENTS.md) in `packages/omo-opencode/`. The hooks and tools guides list every registration step. |
| OpenCode hook handlers and hook tiers | [`packages/omo-opencode/src/plugin/`](packages/omo-opencode/src/plugin/AGENTS.md) |
| OpenCode config pipeline, agent order, tool permissions | [`packages/omo-opencode/src/plugin-handlers/`](packages/omo-opencode/src/plugin-handlers/AGENTS.md) |
| Team mode in OpenCode (off by default) | [`packages/omo-opencode/src/features/team-mode/`](packages/omo-opencode/src/features/team-mode/AGENTS.md), over [`packages/team-core/`](packages/team-core/AGENTS.md) |
| Built-in MCP servers and the other two MCP tiers | [`packages/omo-opencode/src/mcp/`](packages/omo-opencode/src/mcp/AGENTS.md) |
| CLI commands and health checks | [`packages/omo-opencode/src/cli/`](packages/omo-opencode/src/cli/AGENTS.md) |
| Codex plugin, installer, telemetry | [`packages/omo-codex/`](packages/omo-codex/AGENTS.md) |
| Senpi components, memory, thread tools | [`packages/omo-senpi/`](packages/omo-senpi/AGENTS.md) |
| Task tools, teams and the workflow (DAG) engine for Native | [`packages/senpi-task/`](packages/senpi-task/AGENTS.md) |
| Current model of a family, fallback chains | [`packages/model-core/`](packages/model-core/AGENTS.md) |
| Prompt text (ultrawork, modes, agent roles) | [`packages/prompts-core/`](packages/prompts-core/AGENTS.md) |
| Skills shipped to every edition | [`packages/shared-skills/`](packages/shared-skills/AGENTS.md) |
| Skill discovery, precedence, OpenCode built-in skills | [`packages/skills-loader-core/`](packages/skills-loader-core/AGENTS.md) |
| Shared per-user LSP daemon | [`packages/lsp-daemon/`](packages/lsp-daemon/AGENTS.md) |
| Webhook and Discord or Telegram replies | [`packages/openclaw-core/`](packages/openclaw-core/AGENTS.md) |
| Release and publishing | RELEASE AND PUBLISH below, and [`docs/reference/release-process.md`](docs/reference/release-process.md) |
| Website | [`packages/web/`](packages/web/AGENTS.md) |

## ARCHITECTURE INVARIANTS

- **Layering:** Core packages stay harness-neutral and never import an adapter. `script/package-registration-audit.test.ts` and `script/shared-core-extraction-guard.test.ts` enforce this. Many files under `packages/omo-opencode/src/` only re-export a Core package; change behavior in the Core package.
- **Home paths:** Resolve the user's home through `userHomeDir()` and everything in the omo home through `omoHomeDir()`, both from `packages/utils`. `OMO_HOME` can move the omo home. Two guards in `script/` fail on direct `os.homedir()` use.
- **Agent state directory:** There is one canonical location, `~/.omo/agent`, resolved by `canonicalAgentDir()` in [`packages/omo-native/bin/lib/agent-dir.js`](packages/omo-native/bin/lib/agent-dir.js) and its adapter-side twin `resolveAgentHome()` in `packages/omo-senpi/src/components/agent-home/`. EVERY omo entry point (the spawned engine, `omo doctor`, `omo setup`, the local launcher, the local installer) MUST resolve the directory through that helper instead of composing its own default. An explicit `OMO_CODING_AGENT_DIR` (or the legacy `SENPI_CODING_AGENT_DIR` / `PI_CODING_AGENT_DIR`) still wins. Composing a private default is what made settings look erased on update.
- **Canonical agent order:** Sisyphus → Hephaestus → Prometheus → Atlas, unless the user sets `agent_order`. `installAgentSortShim()` enforces it by narrowly patching `Array.prototype.sort` and `toSorted`. Read [`packages/omo-opencode/src/plugin-handlers/AGENTS.md`](packages/omo-opencode/src/plugin-handlers/AGENTS.md) before you touch agent names or order.
- **Hashline edit + read pairing:** When `hashline_edit` is on (default off), every `Read` output is tagged with `LINE#ID` content hashes, and the replacement `edit` tool validates the hash before applying. Stale hash → reject.
- **5-tier hook composition:** Session, ToolGuard, Transform, Continuation and Skill. The tier says who creates a hook, not when it runs: a hook runs only if a handler in `packages/omo-opencode/src/plugin/` calls it.
- **Per-session MCP isolation:** Clients of skill-embedded MCP servers are keyed by session, skill and server, so the same skill in two sessions does not share state.
- **Two fallback systems:** `model-fallback` and `runtime-fallback` (reactive, provider errors) are separate and both off by default. When `runtime_fallback` is enabled it takes over, and the model-fallback path stands down. Each agent and category has its own chain; **there is no single global priority.**
- **OpenClaw bidirectional:** Outbound dispatchers fire on session events; the inbound daemon polls Discord/Telegram and types replies into the tracked tmux pane. A reply is keyboard input to a live session, so never bypass its sender and rate checks.
- **Internal message injection is dangerous:** OpenCode's design lets a plugin break the main session through message APIs such as `session.prompt` and `session.promptAsync`.
  - Root cause to remember: OpenCode `promptAsync` returns before the prompt is durably accepted, and later failures can arrive as `session.error`. Multiple OMO hooks/tools can observe the same idle/error/completion edge and inject the same internal message into a live parent session.
  - Treat every `session.prompt` / `session.promptAsync` call as a write to shared session state. Production code may call them only inside the shared gate, `packages/utils/src/prompt-async-gate.ts`, which `packages/omo-opencode/src/shared/prompt-async-gate.ts` binds to OpenCode routing and re-exports. All other routes must use `dispatchInternalPrompt({ mode: "async" | "sync", ... })` or a proven equivalent gate.
  - Required gate semantics: reserve per session before dispatch, check active session state, keep a short post-dispatch hold, release only on intentional abort/recovery paths, and restore optimistic task/loop state when dispatch is skipped or fails later.
  - Forbidden patterns: raw prompt calls outside the shared gate, `postDispatchHoldMs: 0`, no-session fallback to raw prompt, and new internal message routes without duplicate-injection regression tests.
  - Tests must pin both the shared invariant and the route behavior: update the static raw-prompt audit (kept under the architecture exception), then prove at the shared gate's owner boundary that concurrent/live/idle/error triggers collapse to one dispatch. A new route adds a row to that owner regression, not a new per-route test. The rows cover background completion wakes, fallback retries, team mailbox live delivery, recovery continuations, CLI run resumes, Claude Code hook injections, and sync/background subagent prompts.

## CONVENTIONS

- **Workspace runtime:** Bun 1.5.0 is the repository toolchain, pinned in CI and `.devcontainer/Dockerfile`. Use it for installs, scripts, tests and Bun-targeted packages. Never npm/yarn/pnpm for workspace work.
- **Runtime exceptions:** `packages/omo-native` ships a Node >=24 launcher that may re-exec under a compatible Bun. `packages/lsp-tools-mcp`, `packages/lsp-daemon` and the Codex plugin (`packages/omo-codex/plugin`) target Node and are built with `npm`. Run the review tooling under `scripts/ci/` with the documented `node` commands.
- **TypeScript:** strict mode, ESNext, bundler moduleResolution; Node-targeted packages have their own settings. Bun-targeted tsconfigs list `bun-types` in `types`; Node-targeted ones list `node`. `@types/node` is pinned at the root in both `devDependencies` and `overrides` (same version, bump them together) so the repo's own copy wins type resolution over a parent directory's `node_modules` (#10646).
- **Tests:** Bun test (`bun:test`), co-located `*.test.ts`, given/when/then style: nested `describe` with `#given`/`#when`/`#then` prefixes, or inline `// given` / `// when` / `// then` comments. Never Arrange-Act-Assert comments.
- **Test authoring gate:** before adding or changing a test, answer the four questions in `.omo/rules/test-discipline.md` `## AUTHORING GATE`; extend the contract's owner test instead of adding a near-duplicate.
- **Test isolation:** `bunfig.toml` preloads `test-env.ts` and `test-setup.ts`, which give tests a temporary home and reset shared state between them. Tests that must run serially are listed only in `script/root-test-serial-quarantine.ts`. Do not rename `zauc-*` test directories: the prefix controls `bun test` file order, which their `mock.module()` tests depend on.
- **Test discipline meta-audits:** some tests parse the whole repository and fail on a change made anywhere. `script/AGENTS.md` lists those in `script/`. In `packages/omo-opencode/src/shared/`: `mock-module-lifecycle-audit.test.ts` (`mock.module()` without restore), `prompt-async-route-audit.test.ts` (raw prompt calls outside the gate), `markdown-link-audit.test.ts` (machine-local or broken links in committed Markdown) and `opencode-coupling-audit.test.ts` (non-adapter packages must not import `@opencode-ai/*`).
- **File naming:** kebab-case for files and directories.
- **Module structure:** `index.ts` barrel exports, **no catch-all files** (`utils.ts`, `helpers.ts`, `service.ts` banned), 200 LOC soft limit per file.
- **Imports:** relative inside a package, `@oh-my-opencode/*` names across packages. **No path aliases inside package `src/`**, never `@/`. `packages/web/` is the only exception: it uses `@/*` (Next.js convention) and has its own tsconfig.
- **Config format:** JSONC with comments + trailing commas, Zod v4 validation, snake_case keys.
- **Generated files are committed with their source.** Many bundles under `packages/omo-senpi/plugin/` and `packages/omo-codex/` are build output that is tracked. Change the source, regenerate, and commit both; CI fails when `script/regenerate-generated.ts` finds a difference. The exceptions are `assets/omo.schema.json` and `assets/oh-my-opencode.schema.json`: never commit them in a normal PR, because only the release writes them (#13256).
- **Comments:** AI slop comment patterns are flagged by the `comment-checker` hook (binary: `@code-yeongyu/comment-checker`). Use `// @allow` to bypass a single line. Sparingly.
- **Project skills/commands:** `.agents/` is authoritative during the `.opencode/` → `.agents/` migration, and new skills land in `.agents/` only. OpenCode still loads the `.opencode/` copy when both exist, so change both copies together; drift between them is a bug.

## UNIQUE STYLES

- Singular `script/` (Bun/TS automation) and plural `scripts/` (Node ESM helpers) both exist at root; never merge or confuse them.
- Rule blocks in AGENTS.md / SKILL.md use emphatic all-caps imperatives deliberately (QA mandate, merge policy, prompt gate); they are binding contracts, not style noise.
- Skill precedence is numeric, not directory order; `packages/skills-loader-core/src/features/opencode-skill-loader/merger/scope-priority.ts` holds the table. `opencode-project` outranks `project`, and both outrank the user and built-in scopes.

## ANTI-PATTERNS (BLOCKING)

- Never `as any`, `@ts-ignore`, `@ts-expect-error`.
- Never suppress lint/type errors.
- Never add emojis to code/comments unless user explicitly asks.
- Never commit unless explicitly requested.
- Never run `bun publish` directly — use the GitHub Actions workflow.
- Never modify `package.json` `version` locally — handled by publish workflow.
- Never write to existing files without reading them first (`write-existing-file-guard`).
- Never use `background_cancel(all=true)` — cancel by `taskId` individually.
- Never delete a failing test to make a build green. Fix the code.
- Never bypass a red required check with `--admin`, a skipped or weakened test, retry masking, platform or shell exclusion, or an environment-specific workaround.
- Never em dashes / en dashes / AI filler ("simply", "obviously", "clearly", "moreover", "furthermore") in generated content.
- Never create catch-all files (`utils.ts`, `helpers.ts`, `service.ts`).
- Never empty catch blocks `catch(e) {}`.
- Never let code that copies, migrates, syncs or walks a project's `.omo` run when the project directory is `$HOME` (there `.omo` is the OmO home), and never touch `~/.omo/desktop*`, the desktop app's live data (#9727).
- Never test with Arrange-Act-Assert comments — use given/when/then.
- **Prompt/prose contract tests are forbidden.** Never assert authored agent prompt, `SKILL.md`, rule, `AGENTS.md`, or markdown-instruction wording, headings, section order, fragments, snapshots, negative past wording, or authored text length. Test only machine-consumed fields/sentinels/tool names, byte or shipped-copy equality between real artifacts, or observable runtime behavior such as parsing, routing, dispatch, state, security, and dynamic input propagation. Pure prose has no automated-test seam; review and QA-by-read are the correct verification.
- Never dump business logic into `index.ts` — barrel exports only.
- Prometheus may ONLY edit `.md` files under `.omo/` (enforced by the `prometheus-md-only` hook); FORBIDDEN paths: `packages/*/src/`, `package.json`, config files.

## COMMANDS

Run these from the repository root.

```bash
bun test                          # root suite in one process; packages/AGENTS.md lists the packages it skips
bun run test:fast                 # full local root suite: serial quarantine first, then parallel groups
bun run test:codex                # Codex Light gate (also builds the MCP packages and checks third-party notices)
bun run test:senpi                # Senpi adapter gate (builds the plugin and typechecks first)
bun run test:desktop              # senpi-desktop-* packages
bun run test:computer             # omo-computer-* packages
bun run typecheck                 # bun check on the root, script/, every package and the skill scripts (NOT tsc)
bun run lint                      # copy check, format check and lint; `bun run fmt` fixes the format
bun run build                     # plugin, CLI, Codex plugin, declarations and schemas into dist/
bun run build:all                 # build + the generated platform launchers
bun run build:senpi-plugin        # bundle the Senpi plugin (builds lsp-daemon and ast-grep-mcp first)
bun run build:codex-install       # regenerate packages/omo-codex/scripts/install-dist; commit the output
bun run build:schema              # config schemas into dist/ (only the release writes assets/*.schema.json)
```

## DEVELOPMENT ENVIRONMENT

Cross-harness, one-command dev setup. The **single source of truth** is [`script/agent/setup.sh`](script/agent/setup.sh): it verifies the toolchain (bun/node/git, warns if tmux is missing), runs `bun install --ignore-scripts`, initializes the shared-skills submodules (a failure there only warns), and runs `bun run build` only when `dist/index.js` is missing or `OMO_AGENT_FORCE_BUILD=1` (cheap to re-run). [`script/agent/cleanup.sh`](script/agent/cleanup.sh) removes regenerable transients by default and takes `--deep` to also drop `dist/`, vendored `packages/*/dist/`, and `node_modules/`. [`script/agent/cleanup-hook.sh`](script/agent/cleanup-hook.sh) is the non-blocking Claude Code SessionEnd launcher for that cleanup worker. Every harness below delegates to those scripts, so there is exactly one place to maintain. Claude Code reads [`CLAUDE.md`](CLAUDE.md) (a symlink to this AGENTS.md) and OpenCode reads this file, so every harness shares one infra.

| Harness | Committed wiring | Runs |
|---------|------------------|------|
| GitHub Codespaces / VS Code Dev Containers | [`.devcontainer/devcontainer.json`](.devcontainer/devcontainer.json) + [`.devcontainer/Dockerfile`](.devcontainer/Dockerfile) (Node 24 + Bun 1.5.0 + tmux, matching CI) | `postCreateCommand` runs `setup.sh` on container create |
| Plain Docker | [`script/agent/docker-dev.sh`](script/agent/docker-dev.sh) | builds the same Dockerfile, opens a shell |
| Cursor cloud agents | [`.cursor/environment.json`](.cursor/environment.json) | `install` runs `setup.sh` on environment creation |
| Claude Code | [`.claude/settings.json`](.claude/settings.json) | `SessionStart` runs `setup.sh`, `SessionEnd` launches `cleanup-hook.sh` |
| Codex App (local environments) | [`.codex/setup.sh`](.codex/setup.sh) | committable setup script Codex runs at project root on worktree creation |
| Codex Cloud / Codex CLI | no committable hook | Cloud: paste the `setup.sh` commands into the web-UI Setup script field. CLI: AGENTS.md only. |
| OpenCode (this plugin's own harness) | root [`AGENTS.md`](AGENTS.md) + [`CLAUDE.md`](CLAUDE.md) symlink | no worktree hook; run `script/agent/setup.sh` (Claude Code auto-runs it via `.claude/settings.json`) |

**Credentials and isolation.** [`.env.example`](.env.example) is the committed injection point: copy it to `.env` (gitignored) ONCE and fill in keys (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, optionally `OPENCODE_SERVER_PASSWORD`). `setup.sh` and `qa-sandbox.sh` auto-source `.env`, so credentials are set once per machine and never prompted again. For QA, `source` [`script/agent/qa-sandbox.sh`](script/agent/qa-sandbox.sh): it exports an isolated, throwaway environment (its own `XDG_DATA_HOME`/`XDG_CONFIG_HOME`/`XDG_CACHE_HOME`/`XDG_STATE_HOME` and a fresh `CODEX_HOME` under a `mktemp` dir, plus `OPENCODE_DISABLE_AUTOUPDATE`/`OPENCODE_DISABLE_MODELS_FETCH`) so QA NEVER reads or writes the host's real `~/.config/opencode` or `~/.codex`. Mirrors the `opencode-qa` and `codex-qa` skill conventions. For containerized environments, [`.devcontainer/README.md`](.devcontainer/README.md) documents how to inject provider credentials and your `~/.codex`, `~/.claude`, and `~/.config/opencode` config into the container.

**MAINTENANCE - KEEP THIS IN SYNC.** `script/agent/setup.sh`, `script/agent/cleanup.sh`, and harness launchers such as `script/agent/cleanup-hook.sh` are the contract. Whenever a setup dependency or configuration is added, breaks, or changes (a new build step, a pinned tool version in the Dockerfile, a new env var or credential, a new harness wiring file), you MUST, in the SAME change, update: this section; the matching "Development Environment" / "Credentials & Isolation" sections in [`CONTRIBUTING.md`](CONTRIBUTING.md); [`.devcontainer/README.md`](.devcontainer/README.md) if container config injection changed; and the matching skill (`opencode-qa` for the OpenCode side, `codex-qa` for the Codex side) whose isolation conventions `qa-sandbox.sh` mirrors. Keep `script/agent-env.test.ts`, `script/agent-harness-wiring.test.ts`, and `script/agents-md-dev-env.test.ts` green. `CLAUDE.md` is a symlink to this file, so the Claude side stays in sync automatically. The scripts, the docs, and the skills must never drift out of sync.

## CI/CD

- Every `dev` push runs the light checks. Runtime changes and unavailable diffs also require the Linux root and Senpi tests on that commit (#17376). A non-runtime push may skip these tests; its green status is not release proof.
- `ci-platform.yml` runs the full matrix on the newest `dev` commit. `master` pushes and release dispatches also run every OS. Release proof requires the full run at the pinned SHA.
- Pull requests normally run Linux tests. `script/ci-platform-rules.mjs` selects macOS and Windows independently (#16737), both for an unavailable diff. Web/docs-only changes that need neither platform run `web-doc-tests` instead of the Linux root matrix.
- PRs targeting `master` are closed automatically. They MUST target `dev`.
- When a `dev` push run of `ci.yml` or `ci-platform.yml` ends red, `auto-revert.yml` opens a revert PR for the merge that turned it red (`script/auto-revert-culprit.ts`: the first red head after the last green head; the newest merge when several share the range), enables auto-merge on it and comments on the culprit PR; it never reverts a revert.
- `pin-guard.yml` rejects empty PRs and PRs that claim a Senpi pin their diff does not make. Move the pin only with `bun run pin-bump:senpi`.
- The daily `refresh-model-capabilities.yml` PR merges itself once CI is green. It keeps hand-added entries in `packages/omo-opencode/src/generated/model-capabilities.generated.json`, so a feature PR adds a single entry for a model `models.dev` does not carry yet and does not regenerate the file (#10665). See [`docs/model-capabilities-maintenance.md`](docs/model-capabilities-maintenance.md).
- After editing `ci.yml`, run `bun script/update-release-proof-contract.ts`. How CI selects and partitions tests is in [`script/AGENTS.md`](script/AGENTS.md). Each workflow's header comment explains its trigger and purpose.

## RELEASE AND PUBLISH

`publish.yml` is the only publisher. It runs on manual dispatch, and a beta selector wakes it after green `dev` CI and on a schedule. Read [`docs/reference/release-process.md`](docs/reference/release-process.md) before you dispatch, resume or promote a release, and [`docs/reference/omo-ai-publishing.md`](docs/reference/omo-ai-publishing.md) for `omo-ai`.

- One run publishes `oh-my-opencode`, the `oh-my-openagent` forwarder, the platform launcher packages, `omo-ai` and, with `publish_lazycodex` (default on), `lazycodex-ai`. Stable versions go to the npm `latest` tag and betas to `beta`.
- `lazycodex-ai` is this repository's root package with a rewritten manifest: its own name, bins that start the Codex installer directly, and a smaller `files` list.
- Every channel that publishes `lazycodex-ai` also pushes the Codex marketplace bundle to `code-yeongyu/lazycodex` when its content changed. There is no separate toggle. This needs the secret `LAZYCODEX_SYNC_TOKEN`, which the `preflight-trust` job checks first. The sync copies files and pushes a commit; it is not a git subtree.

## CHANGELOG FRAGMENTS

Never edit `CHANGELOG.md`, the root `changes.md` or any `packages/<name>/changes.md` in a normal PR. A PR that changes a shipped path (`script/changelog-shipping-policy.mjs`) adds exactly one file, `changes/unreleased/<pr-number>.md`: the text that used to go under `## [Unreleased]` (paragraphs or `### Section` bullets), then a `<!-- changes-log: <path> -->` block (heading `## YYYY-MM-DD - <title>`) for each entry that used to be prepended to a `changes.md`. Format: `docs/reference/changelog-fragments.md`. The `changelog-gate` workflow refuses any changelog or log edit on a normal PR and any edit to an existing fragment; the `no-changelog` label waives the fragment only for a PR with no shipped paths. Only the release-state PR (a `release/*` branch in this repository carrying `publish.yml`'s title/body marker, whoever opened it; `script/release-pr-marker.ts`) edits those files: `script/stamp-release-changelog.ts` writes the release section and the log blocks and deletes the fragments, and the PR may carry only the release artifacts listed in `script/changelog-gate.config.ts` (#9961, #10841). Convert an old branch with `bun script/changelog-fragments-cli.ts from-diff --base origin/dev --pr <n>`; a batch PR folds its cars' fragments into its own with `bun script/changelog-fragments-cli.ts fold-batch --base origin/dev --pr <batch>`.

## PR MERGE POLICY

- **PRs into `dev` MUST use merge commits.**
- Merge with `gh pr merge <number> --merge --delete-branch` once the PR's CI is green. There is no other merge gate.
- **NEVER squash merge or rebase merge** PRs in this repository, even if a generic workflow, skill, or GitHub default suggests it.
- If another instruction says `--squash` or `--rebase`, this repo-level rule overrides it.
- **NEVER use `gh pr merge --admin` or any required-check override.** Do not request or act on authorization to bypass a gate.
- A red `dev` push run is answered by `auto-revert.yml`'s revert PR. Land the change again in a new PR that carries the fix; never revert the revert.
- Reducing the failure count is not a green result. Never make a gate disappear through `test.skip`, weakened assertions, retry loops, `continue-on-error`, platform or shell exclusion, or an environment-specific workaround.
