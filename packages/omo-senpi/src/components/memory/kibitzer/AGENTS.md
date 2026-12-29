# Kibitzer

The read-only recall judge. One resident in-process child per bound main session receives every prompt, `tool_call` and `tool_result` as bounded, redacted events, and can do one thing: nudge the main agent toward a stored memory. `memory.recall.enabled` is the only off switch.

This is the only Kibitzer engine. Do not bring back the one-shot judge, its `recall/runs/<id>` directories, or a dual mode.

## Read-only contract

- The child never writes memory. Its tools are exactly `read`, `grep`, `session_entries`, `memory` (`search` and `read` only) and `nudge`: no aliases, no builtin passthrough. The registry is `tools/index.ts`, and `buildKibitzerSidecarSpec` repeats it as the child's allowlist.
- The parent owns every write this surface makes: `recall/sidecars/<encoded-session>/`, the pending nudge file, the surfaced ledger, and the locks under the identity's `runtime/locks`.
- `read` and `grep` stay inside the real workspace root. `memory` serves committed content only and hides `system/`. Every result is redacted before it is capped, and every call charges the wake's budget.
- Memory worker children (`SENPI_MEMORY_REFLECTION`, `SENPI_MEMORY_FACTS`) never feed or receive Kibitzer.

## Where to look

| Path | Purpose |
|------|---------|
| `index.ts` | Live composition: one lazily created sidecar per bound session, the hook sink, and shutdown. |
| `hooks.ts` | The five hook registrations. |
| `events.ts` / `events-payload.ts` / `events-text.ts` | Event stream, payload readers, and redaction with truncation. |
| `sensitive-output*.ts` | Mirror of senpi's redaction rules. |
| `sidecar.ts` | Public surface and state diagram of the lifecycle. The other lifecycle modules are listed in its header. |
| `sidecar-contract.ts` / `wake-policy.ts` | Budgets, deadlines, cooldown and backoff constants. |
| `sidecar-model.ts` / `sidecar-connected-order.ts` / `sidecar-start-ladder.ts` | Which model answers, and the child spec. |
| `sidecar-prompt*.ts` | Seed, wake and reseed envelopes. The persona is `packages/memory-core/src/recall/assets/kibitzer-persona.md`. |
| `settings.ts` | Maps `memory.recall` onto the sidecar. Defaults live in the config schema, not here. |
| `delivery.ts` | Holds accepted nudges and steers them. `../recall-drain.ts` handles the next-prompt path. |
| `nudge-tool.ts` / `tools/` | The five tool closures, their caps and the per-wake budget. |
| `observe*.ts` / `notice.ts` | Wake records, failure streak, directory ownership and entry renderers. |
| `wake-observers.ts` | Telemetry seam shared across re-registrations. |

## Capture

- The host disposes the event ctx when a handler returns. Read the branch, model registry and payload inside the handler and await that read; detached work uses only the plain snapshot.
- One session's captures run in dispatch order. A malformed payload is skipped and never throws into the hook.
- On `tool_result`, capture first and then start delivery without awaiting it. A steer or ledger write that never settles must not hold the turn (#13074).
- Redact before truncating, and truncate before storing, so a cut never exposes the tail of a secret.
- Senpi does not export its redaction module, so `sensitive-output*.ts` mirrors it. `events-redaction.test.ts` compares the mirror with the real dist module; when a senpi bump fails it, update the mirror.

## Waking the child

- Hooks only buffer. The child wakes at a prompt or `tool_call` hook, never at settle, and only for a candidate path that this sidecar has not been offered, that the session has not surfaced, and that is not under `system/`.
- Every new child turn first takes one of `memory.recall.max_concurrent_wakes` leases. The lease lives in the identity's `runtime/locks`, so it is shared by every process using that identity. When all are busy the wake buffers and the next hook retries; nothing polls in the background.
- Reclaim a held lease only on pid and process-start proof that its owner is dead, never by age. An owner that cannot be proven dead keeps it.
- Release the lease on every exit: completion, budget, deadline, failure, shutdown and start failure.
- Arm the deadline before `startChild` or `followUp`. A start that never returns would otherwise hold the lease and the session mutex. A child that arrives after its deadline is aborted and disposed, and begins no turn.
- A steer re-arms the 90 s quiet deadline, but no wake may outlive `KIBITZER_WAKE_MAX_TOTAL_MS` (300 s) from its admission.
- Aborting for budget, deadline or shutdown is not a failure. Nudges accepted before a budget or deadline abort are still delivered; a shutdown delivers nothing and the sidecar is never recreated after it.
- A failed or unstartable child enters backoff and keeps its events and candidates for the retry. Cut each envelope's payload when the envelope is built, so a hook captured during a start is not drained unread.
- The child is replaced at 60% of `sidecar_max_tokens`. Its reseed carries the delivered and rejected paths forward.

## Model choice

- The child is pinned to `memory.recall.category` (default `quick`). A resolution from outside that category is refused, so an advisor never lands on an arbitrary expensive model (#9111). One exception: when the default `quick` has no connected model and the user set none for it, the session's own model answers at low effort, and one notice names it.
- Within the category the first connected candidate leads, even over an unconnected user pin (#9216). A candidate that refuses to start is skipped for the sidecar's life (#10536).
- An empty availability list is a stale first-turn snapshot, not proof that nothing is connected.
- A category that cannot serve a model is a configuration state. It appends one `omo-kibitzer:unavailable` warning per session, neither counts toward the failure streak nor resets it, and recovers when a provider connects.

## Nudges and delivery

- A hint states what the note records. `describeInvalidHint` in memory-core rejects hints that address the agent or give an order, in English or Korean, and the parent re-validates every accepted nudge.
- Use `describeInvalidHint` at admission only. Stored nudges are read back with `isValidHint`, so older records keep rendering.
- Mark a path surfaced when the nudge is accepted, not when it is delivered, so a later wake cannot repeat it.
- Steer only while a tool call is executing, or at the next `tool_result`. A steer queued after the last tool result starts another assistant turn and replaces the final answer of a headless run; such a nudge waits for the next prompt.
- Clear the executing tool calls at `turn_end`. A blocked or aborted call never reports a result, and would otherwise keep the steer gate open.
- Coordinator entries are passive: they ride another source's flush. An idle session is never woken for a nudge alone.
- An accepted compaction drops held nudges, their coordinator entries and the pending file; the sidecar keeps its own context. Session shutdown clears the in-memory state and leaves the pending file.
- The nudge tool returns `terminate: true` once `max_items` is reached. Without it the child must produce an empty closing message, which senpi settles as an error (#7963).

## Observability and retention

- Each settled wake is one bounded, redacted line in `wakes.ndjson`, beside the child's own session JSONL.
- An isolated failure is silent. The third consecutive diagnostic failure of a session appends one `omo-kibitzer:gate` notice; a normal completion or shutdown resets the streak.
- A sidecar directory is removed after seven idle days, never while a live process holds its owner lock. Check idleness again under that lock before removing it, because a session may have come alive during the scan. The sweep is memory-core `retention/sidecars.ts`; `observe-prune.ts` only re-exports it.
- Renderers draw nothing for a malformed stored record. Keep the `omo-memorian:*` read aliases in `../recall-drain.ts`, which render older sessions.
- The telemetry signal in `wake-observers.ts` carries counts, durations and a model id only. Do not add a path, hint or memory excerpt to it.

## Tests

`sidecar.test-support.ts` provides a fake child handle, a fake wake slot and manual timers; `index.test.ts` uses the real wake-lock domain in a temporary identity. Wait on explicit signals with a bounded timeout, never on sleeps.

```bash
bun test packages/omo-senpi/src/components/memory/kibitzer
```
