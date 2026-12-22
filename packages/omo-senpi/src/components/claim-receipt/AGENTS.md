# claim-receipt component

At `agent_before_settle` it classifies the final answer's pass, done and already-exists claims and compares each one with the checks that really ran on the session's branch (#10777).

## Files

| Path | Purpose |
|------|---------|
| `index.ts` | Hooks and per-session state; stays in the entry bundle with `verdict.ts`. |
| `runtime.ts`, `runtime-loader.ts` | The `#omo-claim-receipt-runtime` sidecar. `github-cli-reminder` loads it too, for `toolCallRunsGh`. |
| `classify.ts`, `evidence.ts`, `match.ts` | Pure functions: claims, evidence timeline, verdicts. |
| `shell-words.ts`, `invocations.ts`, `cell-commands.ts` | Decide whether a command line or an eval cell really invokes a check. |

## Invariants

- The component returns boundary entries only. It must never continue the run or call `sendMessage`.
- Shadow mode is the default. Verdict records and the log line are always written; the visible nudge and the `<claim-receipt-flags>` block for `*gate-reviewer` tasks appear only with `--omo-senpi-claim-receipt-nudge`, until replay precision on hand-labelled flags reaches 70% (#10802).
- At most one nudge per user-sourced input. An accepted compaction re-arms it.
- Capture the input epoch before awaiting the sidecar. A user message that arrives during the import must not inherit this answer's flags.
- Memory children (`SENPI_MEMORY_REFLECTION`, `SENPI_MEMORY_FACTS`) are skipped.
- A sidecar that fails to load skips that answer with a warning, and the next answer retries.

## What counts as evidence

- A check counts only when a command invokes it. `echo bun test`, `grep vitest` and a commit message do not.
- In eval cells a string or list argv counts only in the allow-listed command positions of `cell-commands.ts`. An unknown helper counts as no run.
- Eval-cell evidence can support a claim but never contradict one, because cells mix probes, log searches and scratch files.
- A claim is supported by a passing check of a matching kind that ran before the answer and after the last code edit.
- A claim is flagged when no check ran at all and it quotes no observed result, when the latest decisive matching check failed, or when an edit landed after the last pass. A lookup is never a check run.
- A later run with an unreadable outcome must not hide an earlier failure, unless the claim quotes concrete numbers.
- `exists` claims are proven by a lookup or any passing check and are never flagged by an unrelated failure. `done` and `works` claims are not judged without a code edit.

## QA and credit

- `scripts/qa/claim-receipt-replay.mjs` runs the same functions over saved session files. `scripts/qa/claim-receipt-e2e.mjs` is the live RPC proof.
- The idea is inspired by dinobot by roach (PolyForm Noncommercial). No dinobot code, tests or prompt text were used; keep it that way.
