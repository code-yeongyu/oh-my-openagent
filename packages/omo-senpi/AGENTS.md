# omo-senpi

Native Senpi TypeScript extension adapter for oh-my-openagent. Paths below are relative to `packages/omo-senpi/`; commands run from the repository root.

This package is adapter-only. It may depend on harness-neutral core packages and on the Senpi-coupled `@oh-my-opencode/senpi-task` engine. Those packages must not import Senpi, Pi packages or this adapter through their harness-neutral entrypoints. The Senpi runtime boundary stays here.

## Where to look

| Path | Purpose |
|------|---------|
| `src/` | Adapter source and the package audit tests. Own AGENTS.md. |
| `src/extension/` | Composition against Senpi's ExtensionAPI, registration order and shared seams. Own AGENTS.md. |
| `src/components/` | One directory per component; see [Components](#components). |
| `src/install/` | Local installer, uninstaller and the generated `omo` launcher; see [Install](#install). |
| `plugin/` | The Pi package `@code-yeongyu/omo-senpi`: generated bundles, runtimes and skills, and the lazy-sidecar table. Own AGENTS.md. |
| `plugin/scripts/` | Build, stage, sync and freshness scripts. Own AGENTS.md. |
| `scripts/qa/` | Live drivers against the real `senpi` binary. Own AGENTS.md. |
| `skills/` | Native Senpi skills. Own AGENTS.md. |
| `test-support/` | `fake-extension-api.ts` (`FakeExtensionAPI`) drives components without a host. |
| `vendor/` | Vendored bunshin-ts packages; see [Vendored packages](#vendored-packages). |
| `scripts/expect-exit.mjs` | `node expect-exit.mjs <code> -- <cmd...>` asserts a child's exit code. |

`packages/omo-opencode` is a separate build with its own task and team names; parity between the editions is a deliberate follow-up. Do not add a `rules` component: Senpi has builtin rules.

## Components

`src/extension/component-list.ts` is the registration order. Every component gets an `omo-senpi-<name>-disabled` flag from its `name`, which can differ from its directory (`git-master/` registers `git-master-attribution`).

These have their own AGENTS.md:

| Component | Purpose |
|-----------|---------|
| `builtin-mcps` | Remote `context7` and `grep_app` MCP declarations. |
| `claim-receipt` | Compares the final answer's claims with the checks that ran. |
| `computer-use` | Desktop computer use. |
| `config-watch` | Hot reload of the `.omo` configuration chain. |
| `desktop-toolkit` | Toolkits the desktop app hosts for a thread. |
| `device-service` | Device service bootstrap and agent-directory registration. |
| `init-deep-advisor` | Proposes an `init-deep` refresh. |
| `lsp` | Direct LSP tools and post-edit diagnostics through the LSP daemon. |
| `memory` | Persistent agent memory over `@oh-my-opencode/memory-core`. |
| `onboarding` | First-run tour, setup scan and apply RPCs. |
| `side-panel` | Opt-in TUI column. |
| `skill-pointers` | Hidden skill pointers for named skills. |
| `task` | Task, team and workflow tools over `@oh-my-opencode/senpi-task`. |
| `telemetry` | Anonymous usage telemetry. |
| `thread` | Cross-session thread tools. |
| `ultrawork` | Ultrawork directive. |
| `ulw-execute-continuation` | Plan continuation; also covers the rules shared with `ulw-loop`. |
| `x-search` | Credential-gated X search. |

Rules for the smaller ones:

- `config-startup` runs the shared lock-and-journal migration before Senpi reads the unified configuration, then loads the `[senpi]` view through `config-resolution`. Its results surface once, on the first `session_start`. A peer host holding the migration lock is not a warning.
- `model-profile` applies the configured or default model profile to a fresh non-TUI session through the session-only setter. It must not persist the model.
- `bundled-skills` contributes the plugin's skills through `resources_discover`, so that `disabled_skills` and `enabled_skills` can hide them. `contributed-skill.ts` is the shared rule for a component's own skill: it yields silently to a loaded skill of the same name.
- `skill-commands` rewrites a bare `/<bundled-skill>` to `/skill:<name>` inside the `input` event, before every other omo input handler. Do not turn it into a registered command: that could only resubmit with the untrusted `extension` source. It steps aside when another command owns the name. `documented-commands.test.ts` fails when a shipped skill names a command nothing provides.
- `ulw-loop` continues an unfinished loop and keeps its footer current; see `src/components/ulw-execute-continuation/AGENTS.md`.
- `todo-fanout-reminder` adds one reminder per session to the first task-adding `todo` result while ultrawork is armed. It reads ultrawork's shared arming ledger, so compaction resets both together.
- `question-gates` sets `required: true` on a question that gates an action, so an unanswered question never counts as approval (#9774). It matches the headers in `PINNED_GATE_HEADERS`, which the skills pin, and falls back to option labels starting with approve or authorize. It never reads the question text and never sets the flag to false. Pinned headers must fit Senpi's 12-character limit.
- `git-master` adds the `git_master` settings to reads of the `git` skill: the environment prefix and the commit attribution directive. The builders live in `packages/skills-loader-core`. The eval prelude `read(path)` reaches no hook, so it gets neither.
- `github-cli-reminder` points a direct `gh` call at the `github` skill SDK when that skill is listed.
- `fallback-architect` tells the weaker model to consult the `architect` category after a refusal-driven model fallback, whichever model refused (#8513). `detection.ts` mirrors Senpi's `isClassifierRefusal` by hand, stop reason first; update it when Senpi changes its classifier. Reminders are hidden messages and never rewrite the user's text.
- `js-kernel-guard` and `browser-bridge` are eval-only tools. The first keeps `process.exit` from killing the JS kernel; the second carries browser state and the app's Stop for the `browser` skill.
- `feedback` serves `/feedback`, `/bug` and `omo.feedback.*`. It refuses to prepare or send a report on a host without `redactForUpload`, because secrets could not be removed first.
- `claude-code` provides the Claude Code executable when an `anthropic-subscription` turn or sign-in needs it and none is set, cached or on PATH.
- `remote/tui` is the `/remote` command. Each action runs one `$OMO_BIN remote <verb> --json` process, so that no device-service client enters the engine bundle.
- `ast-grep` registers the staged stdio MCP server, `comment-checker` runs after edit tools, `evidence-retention` removes expired `.omo/evidence` folders, and `native-badge` publishes the footer badge.

Helpers without a component: `agent-home`, `call-budget`, `config-resolution`, `formatter`, `omo-sdk`, `post-mutation`, `reinstall`, and the rest of `remote`.

## Build and generated files

- `plugin/extensions/`, `plugin/runtime/` SDK files, `plugin/scripts/install.mjs` and `plugin/daemon-launch-spec.json` are generated and tracked. Regenerate them and commit them with the source change; never edit them by hand. `plugin/runtime/dag/` is the exception: it is hand-written source.
- `plugin/skills/` and `plugin/skills-conditional/` are generated and ignored.
- `node packages/omo-senpi/plugin/scripts/build-extension.mjs --check` rebuilds the outputs and compares them byte for byte, including that each one is tracked.
- Senpi resolves its own peers at load time. Keep `SENPI_LOADER_ALIASES` in `plugin/scripts/build-extension-settings.mjs` aligned with `src/bundle-purity.test.ts`.

## Install

Only local-path installs exist. Install the built package from `packages/omo-senpi/plugin`; do not document npm, git or marketplace distribution for this adapter until it exists in code.

- The installer finds Senpi's settings with `resolveAgentHome`: an explicit directory variable, then `settings.json` under `<omo home>/agent` or the flat omo home, then `~/.senpi/agent`.
- The generated launcher does not probe. It pins the first nonblank `OMO_CODING_AGENT_DIR`, `SENPI_CODING_AGENT_DIR` or `PI_CODING_AGENT_DIR`, otherwise `<omo home>/agent`. The last `--omo-home` before `--` overrides `OMO_HOME`.
- The installer writes or removes only launchers it wrote itself. A caller that passes an environment without `HOME` or `homeDir` is refused before the first write, so the real home is never used by accident (#13253).

## Vendored packages

`vendor/` holds the built output of `@sisyphuslabs/bunshin-ts` and `@sisyphuslabs/bunshin-ts-relay`. Both are proprietary, ship with their LICENSE, are not on npm, and are bundled only into `plugin/runtime/bunshin-ts/sdk.js`.

- `vendor/PIN.json` pins the source commit, manifest and a digest per file. `src/bunshin-ts-vendor.test.ts` fails on drift and on any import of either package by name.
- Their npm dependencies are imported through `#bunshin-ts-dep/<name>`, because Senpi's extension registry claims bare names such as `@sinclair/typebox` for the whole process.
- Re-sync with `bun packages/omo-senpi/scripts/sync-bunshin-ts.ts --bunshin-ts <checkout> --bunshin-ts-relay <checkout> [--commit <package>=<sha>] [--write]`, then rebuild the plugin.

## Engine hosts

- `process` task children run on their session's own host, `p-<key>.sock` (`src/components/task/shard-routing.ts`). A child's children stay on that host. `OMO_RPC_SOCKET*` never routes task children.
- `rpc.sock` is the operator endpoint (`omo daemon run`) and the one the thread tools create sessions on. A terminal session never joins a host; `omo daemon adopt` moves a host session into a terminal.
- An incompatible host that omo does not manage is refused. Never adopt, stop or replace it.
- `plugin/daemon-launch-spec.json` is the only argv source for every host. Change it by rebuilding the plugin.
- `docs/reference/omo-daemon.md` has the costs, the migration and the rollback runbook.

## QA

For adapter code, run the narrowest relevant tests and the package gate, then the live driver for the changed behavior:

```sh
bun check --no-script --all -p packages/omo-senpi/tsconfig.json
bun run test:senpi
SENPI_BIN="$(command -v senpi)" node packages/omo-senpi/scripts/qa/task-e2e.mjs
SENPI_BIN="$(command -v senpi)" node packages/omo-senpi/scripts/qa/team-e2e.mjs
```

- `bun run test:senpi` is the package gate, not live QA. Do not claim live Senpi QA from unit tests alone. The `senpi-qa` skill (`.agents/skills/senpi-qa/`) routes a change to its driver.
- The live drivers build isolated agent directories and ignore a caller's `SENPI_CODING_AGENT_DIR`. Without a `senpi` binary they report `SKIP` or `FAIL`; neither is a pass.
- `bun test packages/senpi-task` covers the engine; see `packages/senpi-task/AGENTS.md`.

Evidence goes under `.omo/evidence/omo-senpi-adapter/<slug>/`, one directory per change. Resolve that path only with the skill's `resolve-evidence-dir.mjs`; the root AGENTS.md has the invocation. The files stay local and are never committed; the PR body carries the summary. Record:

- the command or manual action, and the behavior it was meant to prove;
- the observed result, including the driver's final JSON;
- isolation proof: the sandbox agent directory and whether the real one stayed untouched;
- what was omitted or redacted, especially raw logs that could contain secrets.
