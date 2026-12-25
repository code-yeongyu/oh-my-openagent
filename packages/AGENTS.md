# packages/ - Monorepo Packages

`omo-opencode` is the build entry of the main npm package: `packages/omo-opencode/src/index.ts` is bundled into root `dist/`. The root `package.json` `files` array decides which other packages' files ship with it. Read a package's own `AGENTS.md` or `README.md` before assuming how it is published or deployed.

## Layers

`script/package-registration-audit.test.ts` classifies every workspace into skill, core, MCP or adapter and rejects reverse dependencies.

| Layer | Packages |
|-------|----------|
| Skills | [`shared-skills`](shared-skills/AGENTS.md) |
| Core (listed in `script/core-package-paths.ts`; harness-neutral) | See the table below |
| MCP servers | [`lsp-tools-mcp`](lsp-tools-mcp/AGENTS.md), [`lsp-daemon`](lsp-daemon/AGENTS.md), [`git-bash-mcp`](git-bash-mcp/AGENTS.md), [`ast-grep-mcp`](ast-grep-mcp/AGENTS.md) |
| Adapters | [`omo-opencode`](omo-opencode/src/AGENTS.md) (OpenCode edition), [`omo-codex`](omo-codex/AGENTS.md) (Codex edition, npm alias `lazycodex-ai`), [`omo-senpi`](omo-senpi/AGENTS.md) (Senpi extension), [`senpi-task`](senpi-task/AGENTS.md) (task engine for `omo-senpi`, not harness-neutral), [`omo-native`](omo-native/AGENTS.md) (npm `omo-ai`, the `omo` command) |
| Computer use (adapter layer) | `senpi-desktop-*` (current stack) and `omo-computer-*` (computer-use v3). Their Rust engines live in `crates/`. |
| Outside the workspaces | [`web`](web/AGENTS.md) (omo.dev), `get-worker` (the get.omo.dev Worker), `oh-my-openagent-wrapper`, `gnome-window-rects-extension`, `oh-my-opencode-<platform>` |

## Core packages

| Package | Owns |
|---------|------|
| [`account-core`](account-core/AGENTS.md) | omo account: session, credential store, sign-in, device keys |
| [`agents-md-core`](agents-md-core/AGENTS.md) | Formatting and injecting discovered `AGENTS.md` files |
| [`boulder-state`](boulder-state/AGENTS.md) | Work-plan tracking in `.omo/boulder.json` |
| [`claude-code-compat-core`](claude-code-compat-core/AGENTS.md) | Claude Code plugin, MCP, command and agent loaders |
| [`comment-checker-core`](comment-checker-core/AGENTS.md) | apply-patch parsing and the comment-checker runner |
| [`delegate-core`](delegate-core/AGENTS.md) | Delegate model selection and retry guidance |
| `device-service-core` | SDK over the device service's local API; `src/local-api/` is a vendored client |
| [`hashline-core`](hashline-core/AGENTS.md) | Hash-anchored edit primitives |
| [`isolation-core`](isolation-core/AGENTS.md) | Copy-on-write checkout isolation and merge-back |
| [`lsp-core`](lsp-core/AGENTS.md) | LSP engine and tool definitions |
| [`mcp-client-core`](mcp-client-core/AGENTS.md) | MCP client lifecycle, skill-embedded MCP, OAuth |
| [`mcp-stdio-core`](mcp-stdio-core/AGENTS.md) | JSON-RPC stdio framing and dispatch |
| [`memory-core`](memory-core/AGENTS.md) | Git-backed agent memory engine |
| [`model-core`](model-core/AGENTS.md) | Model resolution, capabilities and family tables |
| [`omo-config-core`](omo-config-core/AGENTS.md) | `omo.json` schema, loader and writer |
| [`openclaw-core`](openclaw-core/AGENTS.md) | OpenClaw gateway and reply-listener daemon |
| [`prompts-core`](prompts-core/AGENTS.md) | Markdown prompts and variant routing |
| [`rules-engine`](rules-engine/AGENTS.md) | Rule and `AGENTS.md` discovery and matching |
| [`skills-loader-core`](skills-loader-core/AGENTS.md) | Skill discovery, built-in skills, skill matching |
| [`team-core`](team-core/AGENTS.md) | Team registry, mailbox, tasklist, state and tmux layout |
| [`telemetry-core`](telemetry-core/AGENTS.md) | Telemetry primitives |
| [`thread-address-core`](thread-address-core/AGENTS.md) | Thread and device address rules shared with the desktop app |
| [`tmux-core`](tmux-core/AGENTS.md) | tmux session, pane and layout primitives |
| [`utils`](utils/AGENTS.md) | Shared utilities, home paths and the prompt gate |

## Published forwarders

- Each `oh-my-opencode-<platform>` package holds only `package.json` and a generated `bin/oh-my-opencode.js`. The payload is the same Node script everywhere, not a native binary; the `-baseline` and `-musl` suffixes exist only for package selection. `windows-arm64` relies on x64 emulation with the Node fallback.
- `oh-my-openagent-wrapper` is the npm package `oh-my-openagent`: a thin forwarder that pins `oh-my-opencode` at its own version and has no lifecycle scripts. `script/verify-openagent-wrapper.mjs` rejects anything more.

## Rules

- Justify the boundary before adding a package; each one adds publish and CI work. A new workspace must be registered in the root `package.json` (workspaces, devDependencies, `typecheck:packages`) and classified in `script/package-registration-audit.test.ts`.
- Never copy code between packages by hand. Share it through a core package, or accept the duplication and document it.
- Never publish a package manually; use the GitHub Actions workflows.
- Never edit a platform launcher payload by hand; change `script/build-binaries.ts` and regenerate.
- `lsp-tools-mcp` and `lsp-daemon` are Node-targeted and built with npm. Run `bun run build:lsp-tools-mcp` or `bun run build:lsp-daemon` before anything that needs their `dist/`.
- Root `bun test` skips `web`, `get-worker`, `lsp-tools-mcp`, `lsp-daemon`, `senpi-desktop-*`, `omo-computer-*` and the Codex plugin. Run their own suites: `bun run test:desktop`, `bun run test:computer`, `bun run test:codex`, or the package's `test` script.
