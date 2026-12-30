# team: durable mailboxes and team members

Team messages are durable files that get steered into the recipient's running turn. A send writes an unread JSON file and returns; it never queues an editable follow-up.

## Who polls what

- The lead session owns one `createLeadPoller` per team whose durable `leadSessionId` matches it. The omo-senpi adapter ticks those pollers on session start and every second, and suspends them during compaction, session switching and shutdown.
- The adapter never polls a member's inbox. Each member process loads `member-extension/`, which runs that member's own poller and tools.
- Members get only the team-scoped `task_send`, which they keep under any agent allow list. They never receive the lead's team and tasklist tools.
- The lead tools are `team_create`, `team_delete`, `task_create`, `task_get`, `task_list` and `task_update` (`tools/team/index.ts`). The OpenCode edition still uses its own team and task tool names.
- Curated read-only agents and the ulw reviewer agents cannot be members (`member-validator.ts`). Other members keep their agent's instructions, allow list and deny list (#13057).

## Exactly-once delivery

- An unread `<messageId>.json` is reserved as `.delivering-<messageId>.json`. It moves to `processed/<messageId>.json` only after the message is seen in the recipient's session.
- `processed/` is the exactly-once ledger. Do not commit a reservation before the message is observed.
- `messaging/session-marker-index.ts` answers "was this message persisted" by reading only the bytes appended to the session JSONL since the last check. Keep it incremental; rereading the file on every tick is too slow.

## Session-start recovery order

`packages/omo-senpi/src/components/task/event-bridge.ts` runs these steps in order:

1. Flush or drop buffered completions.
2. Reconcile and revive the session's children, team members included.
3. Observe the liveness of owned members again.
4. Reclaim stale mailbox reservations.
5. Redeliver completions still owed.
6. Finish TTL cleanup.
7. Poll the owned leads.

A dead member with a persisted session is respawned onto that session without replaying its original prompt. `task.reattach_on_reconcile: false` turns this reattachment off.
