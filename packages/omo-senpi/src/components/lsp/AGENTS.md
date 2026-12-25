# lsp component

## Overview

Daemon-backed Senpi LSP adapter. This component retains only Senpi-facing descriptors, schemas, renderers, path extraction, post-edit wiring, and migration-warning helpers adapted from `pi-lsp-client` / oh-my-pi by Yeongyu Kim. Client, transport, JSON-RPC, manager, server-resolution, project-trust, diagnostics, workspace-edit, and process execution live in `@oh-my-opencode/lsp-core` plus the packaged `@code-yeongyu/lsp-daemon` runtime. Every tool call is forwarded out of process: the component never spawns language servers itself.

## Structure

| Path | Purpose |
|------|---------|
| `index.ts` | Component factory (`createLspComponent`): flag registration, six-tool registration with the daemon runtime wrapped over each `execute`, post-edit `tool_result` hook, run and session lifecycle (`turn_end`/`agent_start`/`agent_settled` for late diagnostics, `session_compact`/`session_shutdown` state reset plus daemon-client cache clear). |
| `post-edit-runtime.ts` | Sidecar entry (`#omo-post-edit-runtime`, `extensions/omo-post-edit.js`), loaded on a session's first edited file: runs the check and hands late diagnostics over. `index.ts` keeps only the registrations. A failed load is logged with the reinstall step and retried on the next edit; the edit itself still succeeds. |
| `event-context.ts` | Shape guards and the session id, shared by both bundles. |
| `daemon-runtime.ts` | Resolves the packaged daemon CLI at `../runtime/lsp-daemon/dist/cli.js` (path must exist). `resolveSenpiDaemonRuntime` adds the `OMO_LSP_DAEMON_CLI` + `OMO_LSP_DAEMON_VERSION` override and the version pattern check; the task component's process sweep uses it. |
| `daemon-scope.ts` | Gives an engine that runs from its own agent directory under `contextFiles.agentDirOnly` a private daemon by setting `OMO_LSP_DAEMON_DIR` (#15470). Every other engine shares `~/.omo/lsp-daemon`. |
| `daemon-tool-client.ts` | Loads the daemon's `client.js` beside the CLI (cached per path), maps Senpi tool names to daemon names (`lsp_diagnostics` -> `diagnostics`, ...), and builds the per-call request context: canonical cwd, the project config paths `.omo/lsp-client.json` then `.pi/lsp-client.json`, the user config path, the install-decisions path, `installDecisionTool: false`. All paths come from `config-paths.ts`. |
| `config-paths.ts` | Where LSP config lives: the branded `.omo/` directory is read first and `.pi/` stays a read-only fallback for trees the brand-dir migration (#8370) has not moved yet. A user file (`lsp-client.json`, `lsp-install-decisions.json`) resolves to the first existing of the omo home (`~/.omo/`, or `OMO_HOME`) and `~/.pi/`, defaulting to the omo home when neither exists. |
| `post-edit-diagnostics.ts` | Post-edit diagnostics over `@oh-my-opencode/lsp-core/post-edit`: mutation tools are `write`/`edit`/`apply_patch`, concurrency 4, per-session not-configured cache, widget lines under key `omo-senpi-lsp`. `post-edit-outcome.ts` maps a daemon answer to the outcome it consumes. |
| `late-diagnostics.ts` | Per-session store of the checks that outlive their edit: a newer edit replaces a file's older check, an error found before a later edit is checked again before it is shown, and a server that has not reported yet is asked again. |
| `adapter/descriptors.ts` | The six ToolDefinitions (`lsp_diagnostics`, `lsp_goto_definition`, `lsp_find_references`, `lsp_symbols`, `lsp_prepare_rename`, `lsp_rename`) with typed details and TUI renderers. |
| `adapter/renderers-*.ts` / `rendering.ts` | Call/result renderers per tool family (diagnostics, navigation, rename, symbols). |
| `adapter/migration-notices.ts` | Scans the project's LSP config (the first existing of `.omo/lsp-client.json` and `.pi/lsp-client.json`) for non-disabled entries carrying `command`/`env` and produces `untrusted_project_lsp_command` notices. |
| `adapter/schema.ts` / `language-mappings.ts` | TypeBox `defineTool` helper and extension-to-language tables. |

## Wiring

- `registerLspFlags` always runs; two boolean flags, both default `true`: `omo-senpi-lsp-tools-enabled` gates the whole component (early return when `false`), `omo-senpi-lsp-post-edit-diagnostics-enabled` gates only the post-edit hook.
- The tools register with `exposure: "search"` and lazy activation, so a session that never uses LSP does not pay for their schemas (#11454).
- Each registered tool's `execute` ignores the Senpi-provided context and calls `callPackagedDaemonTool(name, args, {signal})`, which lazily imports the packaged daemon client and forwards with the current request context.
- One `tool_result` handler runs the formatter (`../formatter/formatter.ts`) first, then diagnostics on the formatted result. A formatter error returns at once with `isError: true` and skips diagnostics. The formatter runs even when the post-edit diagnostics flag is off.
- Post-edit: for a mutation tool, `handlePostEditDiagnosticsToolResult` reports "(OmO) Checking LSP Diagnostics" tool-hook status, runs `lsp_diagnostics` with `severity: "error"` through the daemon, appends the diagnostic blocks that are ready within 50 ms to the tool result content, and syncs the `omo-senpi-lsp` widget. A daemon `not_configured` availability answer becomes a cached per-extension skip.
- Late diagnostics: a slower check does not hold the edit. `turn_end` returns its finished blocks as a session entry, so they are in the next request. When the run is about to end it waits for the running checks, and an error asks for one more answer; a stop ends that wait at once. A check that is left when the run has settled, for example after an abort, is written with `sendMessage` and without a turn once it finishes. Never send into a running turn: Senpi drops that message when the person stops the run. A terminal also gets a notice, because Senpi announces returned entries to RPC clients only. A result without a session id is still awaited, because nothing could deliver it later.
- Order of late checks: servers may publish without a version, so a file's newer check starts only after its older one was answered. A recheck starts after the later edits were answered and passes `recompute`, because `lsp-core` otherwise returns the stored answer for an unchanged file. An `unpublished` answer or a freshness timeout means "not reported yet" and is asked again, up to 10 answers; the end of a run waits for one of them only. When one edit changed several files, the silent ones go on as a check of their own, so they never hold back an error the others already gave. A file that a later command removed is dropped from its check: a missing file is not an error to fix.
- `session_shutdown` deletes per-session post-edit state and clears the daemon client module cache; `session_compact` resets only the session's not-configured cache.

## Conventions

- Config-notice warnings fire once through `ctx.logger.warn`, deferred until after the first paint.
- The daemon version and CLI override are validated fail-closed: an unpaired override, a relative path, a missing file, or a path that is not a regular file throws at resolution.
- Session ids come from `sessionManager.getSessionId()` on the event context; a missing id degrades to an anonymous state slot, never a crash.

## Anti-patterns

- Do not read project-local `lsp-client.json` commands (`.omo/` or `.pi/`). They're intentionally ignored here; users who still need custom LSP commands must move those definitions to their user `~/.omo/lsp-client.json` (`~/.pi/lsp-client.json` is still read as a fallback). Project configs may keep safe fields such as extensions and priorities, but command/env entries only produce a migration warning.
- Do not add LSP client, transport, or server-management logic in this component; that belongs to `lsp-core` and the daemon package.
- Do not enable `installDecisionTool` in the request context; the Senpi adapter has no interactive install-decision surface.
