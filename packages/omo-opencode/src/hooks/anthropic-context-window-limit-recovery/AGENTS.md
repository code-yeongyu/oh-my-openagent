# Context window limit recovery

Session tier hook that recovers a session after the provider rejects a request for exceeding the context window. `recovery-hook.ts` handles the events and `executor.ts` runs the recovery. Avoiding the limit in advance is the job of `../preemptive-compaction.ts`.

## Recovery flow

1. `session.error` is parsed by `parser.ts`. A token-limit error marks the session pending and schedules `executeCompact` after 300 ms. An error on `message.updated` only marks it pending; the next `session.idle` runs the recovery.
2. If a recovery is already running for the session, only deduplication runs (`deduplication-recovery.ts`). It needs `experimental.dynamic_context_pruning.enabled`.
3. `executeCompact` skips a session that is still active.
4. Aggressive truncation runs first, but only when `experimental.aggressive_truncation` is `true` and the reported tokens exceed the limit. It truncates the largest tool outputs (`target-token-truncation.ts`). If that is sufficient, it sends an automatic prompt and stops there. Keep this opt-in: the documented default is off (#3899).
5. Otherwise `summarize-retry-strategy.ts` runs. For a "non-empty content" error it first repairs empty messages (up to 3 attempts), then it calls `session.summarize` with retries.

`session.compacted` and `session.deleted` clear all state for the session.

## Limits

`RETRY_CONFIG` and `TRUNCATE_CONFIG` in `types.ts` hold the limits: 2 summarize attempts with 2 s initial backoff (factor 2, max 30 s), and up to 20 truncations toward 50% of the token limit at 4 characters per token.

## Two storage backends

OpenCode stores messages either as JSON files or in SQLite. Message repair and truncation therefore exist twice: `empty-content-recovery.ts` and `tool-result-storage.ts` edit files, while the `*-sdk.ts` variants go through the client when `isSqliteBackend()` is true. Change both when you change the behavior. The `storage/` directory holds the readers and writers they share.
