# docs/ - User-Facing Documentation

Guides, reference pages, sample configs and legal texts. The website in `packages/web/` renders some of them, so a change here also runs `web-ci.yml` and, on `dev`, deploys the site through `web-deploy.yml`.

## Pages the site renders

`packages/web/lib/docs-sections-data.mjs` maps files to routes. Renaming or moving a listed file breaks the site build, and OmO Desktop links to the standalone routes.

- Sections of `/docs`: `guide/overview.md`, `guide/installation.md`, `guide/orchestration.md`, `guide/agent-model-matching.md`, `guide/team-mode.md`, `guide/computer-use.md`, `reference/computer.md`, `reference/cli.md`, `reference/configuration.md`, `reference/features.md`, `manifesto.md`.
- Standalone pages: `/docs/install`, `/docs/workflows`, `/docs/agents`, `/docs/keywords`, `/docs/telemetry`, `/docs/desktop-updates`, each from the `guide/` file of the same name.

## Where to look

| Topic | File |
|-------|------|
| Installing | `guide/install.md` (one-line installer), `guide/binary-install.md`, `guide/installation.md` (the editions, plugins included), `guide/migrating-from-opencode.md` |
| Using OmO | `guide/overview.md`, `guide/orchestration.md`, `guide/agents.md`, `guide/keywords.md`, `guide/workflows.md`, `guide/team-mode.md`, `guide/senpi-task.md`, `guide/btw.md`, `guide/computer-use.md` |
| Models | `guide/agent-model-matching.md`, `model-capabilities-maintenance.md` |
| Config | `reference/configuration.md`, `reference/omo-json.md`, `reference/opencode-config.md` (keys only the OpenCode edition reads), `examples/` |
| CLI, daemon, threads | `reference/cli.md`, `reference/omo-daemon.md`, `reference/omo-thread.md`, `reference/omo-home.md`, `reference/omo-install-contract.md` |
| Remote sessions and SDK | `reference/remote-sessions.md`, `reference/omo-remote-sdk.md`, `reference/omo-sdk-first-party-design.md`, `reference/omo-sdk-authority-and-custody.md`, `reference/rpc-relay-parity.md` (generated), `design/memory-sync-desktop-recover.md` |
| Computer use | `reference/computer.md`, `reference/computer-run-sandbox-threat-model.md`, `reference/computer-stop-authority.md`, `reference/computer-use-eval.md`, `reference/desktop-attach-threat-model.md` |
| Trust and custody | `reference/engine-trust-user-namespaces.md`, `reference/keychain-helper-custody-threat-model.md` |
| Workflow engine and monitors | `reference/mass-ulw-protocol.md`, `reference/monitor.md` |
| Telemetry | `guide/telemetry.md`, `reference/codex-telemetry.md`, `reference/senpi-telemetry.md` |
| Releasing | `reference/release-process.md`, `reference/changelog-fragments.md`, `reference/emergency-chain.md`, `reference/operator-built-darwin-release.md`, `reference/omo-ai-publishing.md`, `reference/lazycodex-npm-reservation.md`, `guide/desktop-updates.md` |
| Contributor internals | `reference/features.md`, `reference/opencode-prompt-composition.md`, `reference/prompt-async-gate-rfc.md`, `reference/shared-core-multi-pr.md`, `reference/re-export-shim-inventory.md`, `reference/rules-injection-cross-module-comparison.md`, `reference/omob-dev-binary.md`, `performance/` |
| QA and evidence | `reference/web-terminal-visual-qa.md`, `reference/github-attachment-upload.md` |
| Problems | `reference/known-issues.md`, `troubleshooting/ollama.md` |
| Other | `legal/`, `templates/AGENTS.md.example`, `i18n-glossary.md` (translation terms; edit it before the catalogs) |

## Rules

- Never add a file to `guide/` or `reference/` without adding it to the table above.
- In `guide/` and `reference/`, explain OmO-specific terms the first time they appear.
- Link with relative paths. `packages/omo-opencode/src/shared/markdown-link-audit.test.ts` fails on machine-local absolute paths and on links that do not resolve.
- Write Markdown only, without HTML such as `<details>`; some terminals render it badly. The one exception is the generated-file comment.
- Use `jsonc` fences for config snippets so comments survive.
- Never paste agent-facing system prompts here. They live in `packages/omo-opencode/src/agents/` and `packages/skills-loader-core/src/features/builtin-skills/`.
- Never document changed config keys without updating `packages/omo-opencode/src/config/schema/` and checking `bun run build:schema`. It writes `dist/`; never commit `assets/*.schema.json`, which only the release writes (#13256).
- Terminal screenshots must come from `script/qa/web-terminal-visual-qa.mjs`. Never use `tmux capture-pane` as evidence of color, layout or CJK text; tmux is for boot smoke only.
- `reference/rpc-relay-parity.md` is written by `bun script/rpc-relay-parity.ts`; edit `script/rpc-relay-parity.rows.json` instead.
