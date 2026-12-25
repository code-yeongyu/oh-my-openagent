# src/__tests__/ - Plugin Startup Benchmarks

These tests break the usual co-located `*.test.ts` convention on purpose: they boot the whole plugin and check its startup.

| Path | Checks |
|------|--------|
| `perf/plugin-init.test.ts` | Median startup time across three runs stays under a fixed budget |
| `perf/plugin-init-team-mode-resume-defer.test.ts` | Startup settles even when the client call that team resume needs never returns |

## Fixtures

`perf/fixtures/in-tree/` is a synthetic project tree for the startup benchmark. Its three `AGENTS.md` files (`in-tree/`, `in-tree/src/`, `in-tree/packages/pkg-one/`) are one-line test data, not documentation. `/init-deep` and any other doc tooling must leave them as they are, because expanding them changes the benchmark baseline.
