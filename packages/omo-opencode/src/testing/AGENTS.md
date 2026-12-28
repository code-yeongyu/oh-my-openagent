# src/testing/ - Plugin Startup and Test Mocking

Despite the name, `create-plugin-module.ts` is production code: `createPluginModule()` builds the real plugin that `src/index.ts` exports. It lives here because every startup stage can be replaced through its `PluginModuleDeps` overrides. `module-mock-lifecycle.ts` is test-only; the root `test-setup.ts` preloads it for the whole repository.

## Startup sequence

The order in `serverPlugin` matters:

- The agent sort shim is installed first, before any agent list can be sorted. `setAgentSortOrder` applies the configured order once config is loaded.
- Legacy config migration runs before config is loaded, once per plugin module. A migration error is reported and startup continues.
- Config comes from `loadConfigChain` (`validatePluginConfig`), which runs once and feeds every later stage. The `loadPluginConfig` entry in the deps is not called during startup, so overriding it in a test has no effect.
- `detectDuplicateOmoPlugin()` returns an empty hook set when a second copy of the plugin is loaded.
- `warmLiveServerProbe` and the process sweep are started without being awaited. Neither may block or fail startup.
- Team mode is imported dynamically, and a failure there only warns.

## Wired only here

- `experimental.session.compacting` and `experimental.compaction.autocontinue`. Their logic is in `src/plugin/session-compacting.ts`.
- `dispose`: stops the runtime skill server, then calls `createPluginDispose` (sidebar mirror, background manager, skill MCP clients, hooks).
- `recordPluginTelemetry`, the `tui.json` self-heal (`ensureTuiPluginEntry`, which runs even when the sidebar is disabled), and live parent-wake routing (`src/shared/live-server-route.ts`, disabled by `experimental.disable_live_parent_wake_routing`).

## Changing it

| Task | How |
|------|-----|
| Add or reorder a startup stage | Edit `serverPlugin`, and keep the ordering rules in this file in sync |
| Add an injectable dependency | Extend `PluginModuleDeps` and `defaultPluginModuleDeps` together |
| Test a stage | Pass its key to `createPluginModule({ ... })`. Prefer this to `mock.module()`. |

## Module mocks

- `module-mock-lifecycle.ts` wraps `mock.module` and `mock.restore`, so that one test file's module mocks do not leak into the next. It snapshots the original exports and tracks which file owns each mock.
- `preserveModuleMocksForTestFile(import.meta.url)` keeps a file's mocks through the global cleanup. Pair it with `restoreModuleMocksForTestFile`.
- `src/shared/mock-module-lifecycle-audit.test.ts` fails when a test calls `mock.module()` without restoring it.
- Ownership comes from the call stack. If you move this file or `test-setup.ts`, update `isInternalStackPath`.
