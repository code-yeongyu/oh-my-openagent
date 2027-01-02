# oh-my-openagent (OmO)

> **HOLD THE FUCK UP. THIS ENTIRE GODDAMN CODEBASE IS BEING RIPPED APART AND REBUILT RIGHT NOW. A MASSIVE MULTI-HARNESS AGENT OS REFACTOR IS IN PROGRESS — WE ARE RESTRUCTURING EVERYTHING TO SUPPORT MULTIPLE AGENT HARNESSES (OPENCODE, CODEX, PI, AND OTHERS). DO NOT TRUST THE STRUCTURE BELOW AS STABLE. READ THE [ROADMAP](./ROADMAP.md) BEFORE YOU TOUCH ANYTHING OR SO HELP ME GOD.**

## HOW TO DELIVER A CHANGE

Work in a fresh git worktree off `dev`, never in the main checkout and never by committing to `dev`. Open a reviewer-readable English PR (what changed, why, observed behavior, QA and evidence, residual risk) and see it through to merge under **PR MERGE POLICY** below. The `work-with-pr` skill covers this flow, and the `git` skill covers conflicts; after resolving one, re-run only the QA whose inputs changed.

Match planning and QA to the change. Pick the row by what the change can break, not by line count; when two rows fit, take the lower one.

| Change | Planning | QA before merge |
|---|---|---|
| **No runtime effect:** docs, comments, `AGENTS.md`, tests only | None | Re-read the result, check the paths and commands it names, and run the tests you changed. No harness QA and no evidence file |
| **One behavior on one surface:** a bug fix, a tool or hook tweak, a skill or agent prompt | A short todo list | Related tests, plus one scenario in the real harness that reaches the changed behavior |
| **Wide or hard to undo:** several packages or harnesses, a new hook or lifecycle event, config schema or migration, installer, publishing, auth, data deletion | A written plan before the first edit: files, changes, the check for each | The package's full gate, plus the QA skill's scenarios for every affected surface, before and after |

- Run each check once on the final code. Repeat it only when its input changed or it failed, and do not re-run elsewhere what CI already proves on the same commit.
- `bun test` and typecheck alone do not prove a runtime change: the last two rows need the real harness.
- Use a goal or the `ulw-loop` when the user asks for one or the work spans many turns, not for every patch.

### Harness QA

| Changed package | Skill (`.agents/skills/`) | Unit gate |
|---|---|---|
| `packages/omo-opencode/` | `opencode-qa` | related `bun test` files |
| `packages/omo-codex/` | `codex-qa` | `bun run test:codex` |
| `packages/omo-senpi/`, `packages/senpi-task/` | `senpi-qa` | `bun run test:senpi` |

QA must never touch the user's real state, whatever the size of the change:

- **OpenCode:** run any spawned `opencode` with `XDG_DATA_HOME`, `XDG_CONFIG_HOME`, `XDG_STATE_HOME` and `XDG_CACHE_HOME` pointed at temp dirs (the bundled scripts do this), and compare `SELECT count(*) FROM session` in the real `opencode.db` before and after. Prove a hook change with `scripts/sse-hook-probe.sh --event <name>`. tmux only shows that the TUI boots and takes keys; assert behavior through `opencode run --format json` or the server API and SSE.
- **Codex:** the skill uses an isolated `CODEX_HOME` and a local mock model, and asserts that the real `~/.codex/config.toml` is unchanged. Prove a hook change with `scripts/app-server-drive.sh --plugin` (`hook/started`, `hook/completed`), and an installer change with `scripts/install-verify.sh`. Never QA the published package.
- **Senpi:** the drivers in `packages/omo-senpi/scripts/qa/` build their own `SENPI_CODING_AGENT_DIR` and ignore yours. Record the driver's `realSenpiUntouched` field. `SKIP` because the `senpi` binary is missing is not a pass.

### Evidence

For the last two rows, save the decisive captures under `.omo/evidence/<YYYYMMDD>-<short-slug>/`. Live Senpi QA instead uses the path printed by `node .agents/skills/senpi-qa/scripts/resolve-evidence-dir.mjs --repo-root "$(git rev-parse --show-toplevel)" --slug <YYYYMMDD>-<short-slug>`. Evidence stays local: the directory is gitignored, and `script/tracked-evidence-paths-audit.test.ts` fails the build if an evidence path is tracked (#8703). Do not create another capture directory in the worktree.

In the PR body's **QA & Evidence** section say what was tested, what was observed (with the decisive excerpt and one `sha256sum` line per evidence file), why it is enough, and what was left out. Never include secrets, raw env dumps, tokens or auth headers.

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
- Rule blocks in SKILL.md files use emphatic all-caps imperatives deliberately; they are binding contracts, not style noise.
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
- Never turn a red check green with a skipped or weakened test, retry masking, platform or shell exclusion, or an environment-specific workaround.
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

- Ordinary CI stays on GitHub-hosted runners. Never route pull requests (including internal ones), forks, issue events or `workflow_run` jobs to InstaBox. Only a release dispatch in this repository may use `instabox-small`, `instabox-medium` or `instabox-large`. Preserve the dispatch gate on every reusable release path.
- Select the Linux pool once per release. Use InstaBox for tests, smoke checks and registry waits. Build JavaScript packages, pack all npm tarballs and write their checksums on GitHub-hosted runners from a fresh checkout of the release commit. Keep these jobs separate from the upload jobs. Never restore dedicated runner build caches on hosted jobs. Fall back to hosted Ubuntu if no dedicated job starts within three minutes. Keep signing and write credentials on hosted jobs with no build. The hosted npm jobs use trusted publishing, verify each batch against the SHA-256 manifest and the package names and versions, and check the registry before each upload attempt. A later hosted job compares npm integrity with the packed bytes. Keep the forwarder behind the payload installability check.
- One run publishes `oh-my-opencode`, the `oh-my-openagent` forwarder, the platform launcher packages, `omo-ai` and, with `publish_lazycodex` (default on), `lazycodex-ai`. Stable versions go to the npm `latest` tag and betas to `beta`.
- `lazycodex-ai` is this repository's root package with a rewritten manifest: its own name, bins that start the Codex installer directly, and a smaller `files` list.
- Every channel that publishes `lazycodex-ai` also pushes the Codex marketplace bundle to `code-yeongyu/lazycodex` when its content changed. There is no separate toggle. This needs the secret `LAZYCODEX_SYNC_TOKEN`, which the `preflight-trust` job checks first. The sync copies files and pushes a commit; it is not a git subtree.

## CHANGELOG FRAGMENTS

Never edit `CHANGELOG.md`, the root `changes.md` or any `packages/<name>/changes.md` in a normal PR. A PR that changes a shipped path (`script/changelog-shipping-policy.mjs`) adds exactly one file, `changes/unreleased/<pr-number>.md`: the text that used to go under `## [Unreleased]` (paragraphs or `### Section` bullets), then a `<!-- changes-log: <path> -->` block (heading `## YYYY-MM-DD - <title>`) for each entry that used to be prepended to a `changes.md`. Format: `docs/reference/changelog-fragments.md`. The `changelog-gate` workflow refuses any changelog or log edit on a normal PR and any edit to an existing fragment; the `no-changelog` label waives the fragment only for a PR with no shipped paths. Only the release-state PR (a `release/*` branch in this repository carrying `publish.yml`'s title/body marker, whoever opened it; `script/release-pr-marker.ts`) edits those files: `script/stamp-release-changelog.ts` writes the release section and the log blocks and deletes the fragments, and the PR may carry only the release artifacts listed in `script/changelog-gate.config.ts` (#9961, #10841). Convert an old branch with `bun script/changelog-fragments-cli.ts from-diff --base origin/dev --pr <n>`; a batch PR folds its cars' fragments into its own with `bun script/changelog-fragments-cli.ts fold-batch --base origin/dev --pr <batch>`.

## PR MERGE POLICY

- **PRs into `dev` MUST use merge commits.**
- The default is `gh pr merge <number> --merge --delete-branch` once the PR's CI is green, or auto-merge. There is no other merge gate.
- **NEVER squash merge or rebase merge** PRs in this repository, even if a generic workflow, skill, or GitHub default suggests it.
- If another instruction says `--squash` or `--rebase`, this repo-level rule overrides it.
- A maintainer, or an agent working for one, may force merge a finished PR with `gh pr merge <number> --merge --admin` while checks are pending or red (owner's order, 2026-12-15). Drafts and PRs labeled `hold` are never merged this way. Whoever forces the merge follows the `dev` run and fixes forward. Publishing keeps its own rule: `docs/reference/release-process.md` allows no override.
- A red `dev` push run is answered by `auto-revert.yml`'s revert PR. Land the change again in a new PR that carries the fix; never revert the revert.
- Reducing the failure count is not a green result. Never make a gate disappear through `test.skip`, weakened assertions, retry loops, `continue-on-error`, platform or shell exclusion, or an environment-specific workaround.
