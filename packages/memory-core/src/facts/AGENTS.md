# facts: durable fact-extraction pipeline

Queues extracted facts durably, caps payloads, routes them to people cards, and
recovers from crashes, with monotonic watermarks and fail-closed parsing.

## WHERE TO LOOK

| File | Role |
|------|------|
| `queue.ts` | `FactsQueue`: atomic enqueue/publish with monotonic watermarks |
| `parked.ts` | Moves entries of parked conversations out of the hot queue directory and back |
| `schema.ts` | Versioned queue/cursor/consumed record shapes; fail-closed validation |
| `extraction.ts` | `applyFactsBatch()`, `parseFactsExtractionJsonl()` validation |
| `payload-cap.ts` | `selectCappedFactsBatch()`: the envelope budget (`MAX_FACTS_PAYLOAD_BYTES`). A single entry above it is reported in `oversized`, which the omo-senpi adapter may run alone under its own larger budget (#8984) |
| `failures-{schema,backoff,store,selection}.ts` | Failure records, backoff/clear-on-success, starvation-aware `selectLaunchable()` |
| `person-routing.ts` | `planFactsRouting()`: alias resolution, observation normalization, render targets |
| `mutation-plan.ts` | `planFactsMutation()` + `factsRecordsHash()`: dirty-parent guard, deterministic ops |
| `recovery*.ts` | `applyFactsRecovery()`, ownership/reservation finalization, setter-race handling |
| `person-index.ts`, `assets/facts-persona.md` | Person index + extraction persona prompt |
| `agreements-target.ts` | Renders `system/agreements.md` for a batch's `agreements` records (from the adapter's `record_agreement` tool) inside the same facts commit; `factsRecordsHash` covers them only when present, so older recovery envelopes still validate |

## CONVENTIONS

- **Wire contracts are exported on purpose.** Queue/cursor/consumed records,
  extraction unions, failure states, and recovery paths are versioned public
  shapes; changing them is a cross-package event, not a refactor.
- **Durability is structural:** every durable write goes `.tmp`, then rename,
  mode `0o600`, under an identity-scoped lock. No in-place mutation.
- **Malformed state never blocks the pipeline:** an unreadable queue entry is
  skipped, and cursor or consumed JSON reads as its initial value. The failures
  file is the exception and throws `FactsFailuresCorruptError`.
- **Filenames are Windows-safe:** colon-free UTC timestamps plus hashed
  conversation/message identifiers (opaque IDs, never lexical anchors).
- **Ordering is by canonical journal position / snapshot boundary**, not
  message-ID ordering; queue publication accounts for retained and parked queue
  files to close crash windows.

## ANTI-PATTERNS

- Never regress enqueue or consumed watermarks when an older batch settles.
- Do not compare opaque message IDs lexically or anchor position on
  non-canonical trailing entries.
- Do not truncate an oversized single entry. Report it as oversized and leave
  it unconsumed; caps apply to batches, not to the content of entries.
- Do not bypass atomic publication, identity-scoped locking, or fail-closed
  parsing when touching durable facts state.

## QA

```bash
bun test packages/memory-core/src/facts/
```

Integration-heavy: temp identity/git repos and explicit race/recovery
scenarios. Await exact state transitions; do not add fixed sleeps.
