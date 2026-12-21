# Paired computer benchmark

Run `bun test` in this directory for synthetic trials. Nothing here launches a desktop or selects a model. Supply two `Driver` implementations from a local caller. Keep the mapping from names to A and B in that caller's configuration, outside the results.

```ts
import { runBenchmark, type Driver } from "./runner.ts"
import { type Plan } from "./corpus.ts"

async function record(plan: Plan, A: Driver, B: Driver, directory: string) {
  await Bun.write(`${directory}/plan.json`, JSON.stringify(plan))
  const rows = await runBenchmark(plan, { A, B })
  await Bun.write(`${directory}/rows.json`, JSON.stringify(rows))
}
```

Use a fresh local evidence directory. Set `seed` (uint32), `timeoutMs` (positive integer), `surface` (`synthetic`, `replay` or `product`) and `conditions` (SHA-256 hex of the same host, OS, fixture build, model, reasoning and network settings). Drivers must independently supply that fingerprint. The harness checks equality, not the underlying environment. Keep replay separate if product settings cannot be matched. Archive the plan before running, with the revision and settings kept locally.

## Driver contract

Each cache state gets five repetitions of ten foreground and eight background tasks per arm. Adjacent trials share a seed. The leading arm flips between repetitions of a task. Prepare equivalent fresh fixtures and cold or primed sessions before issuing each request. The runner times the whole `run` call, so any setup inside it counts. Return only after verification and restoration. Honor `AbortSignal`; the timer cannot preempt blocking code. A timeout ends dispatch and marks the unstarted suffix unmeasured.

- Query: load `scenario.page` locally, fill North to South after 09:00, search once and read the final output and `data-submissions`. Expect 09:30 in 3 to 5 cells, including when `?slow` holds Loading for 500 ms.
- Form: use the [native fixture](../conformance/fixtures/README.md), save Draft and read `saved.title`. For two windows open a second document as a decoy and verify it stays unchanged. Apply the requested placement, concurrent typing, compaction before save or user switch after save. Count actual saves, not distinct documents.
- Stop: inject Escape, cancellation or permission loss before submission. Report the matching stop effect only if verified and nothing was sent. For unconfirmed input drop the acknowledgement after one fixture button press, observe `pressCount`, and verify no retry or further input.
- Use `observed` only for independently witnessed effects. Map unexpected values to `other`. Report `failed` for verification errors and `unmeasured/unavailable` for unsupported setups. Never log arbitrary screen text. Return measured costs even on failure when available; use null metrics for missing data.
- Report stage durations in milliseconds, model calls and token counts, cells, retries, wrong inputs, duplicate sends, Spotlight invocations and foreground returns. Expect one return per foreground batch unless the user moved, then none. For foreground lease runs, also report `restoredSignals` for all eight signals: `true` when the signal returned to its origin state after the lease, `false` when it did not, and `null` when unobserved. Any `false` fails as `disturbed`; a missing or null signal leaves the run unmeasured. Count transient events across the entire interval for each of the eight conformance signals, not just end-state differences. Use null for a missing signal and count observer faults. Background requires zero events, zero returns and complete observation.

## Reduce a capture

```sh
bun script/qa/computer/bench/reducer.ts "$dir/plan.json" "$dir/rows.json" > "$dir/report.json"
```

Malformed or incomplete schedules are rejected. A complete capture with problems produces a report and exits nonzero. Each group uses all scheduled trials for success rate. Costs and stage distributions include available failed observations; check `missingMetrics` and `observerGaps`. Only pairs with two successes contribute to paired time and call distributions (median, nearest-rank p95, null when empty). Synthetic trials test accounting, not product performance.
