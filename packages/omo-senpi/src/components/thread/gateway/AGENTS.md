# thread gateway

Every send goes through this directory: a durable row in `<agent dir>/gateway/gateway.sqlite`, a best-effort wake, and a drain in the receiving session.

## Send path

- `pipeline.ts` chooses a transport from the resolved target: `local-transport.ts` (the engine and store here) or `../remote/relay-transport.ts`. Code past that point must not branch on the device, and both transports answer the same facts.
- `engine.ts` is the sender half. One `BEGIN IMMEDIATE` transaction writes the row, receipt, budgets and inbox marker; the `wake` follows. The sender reads the outcome from the row, never from the wake reply.
- Announce a stored delivery with `wake` only, never with `prompt`. A prompt would bypass the row and could deliver the message twice.
- `drain.ts` is the receiver half and the only path that admits a queued row. It claims in one transaction, calls the engine outside any transaction, and records the outcome in another. A row is `applied` only once the engine's ledger reports the transcript entry as emitted. Wakes that arrive before a pass begins share that pass; a wake during a pass queues the next one.
- `registration.ts` registers the control endpoint. The order matters: persist the session header, register with senpi, then record the incarnation in the store. Every wake waits for that record, and a session senpi cannot register does no gateway I/O.
- `adapter.ts` holds the engine contract. Make every senpi call go through its ports.
- An envelope with `authority: "creator"` renders as the session's own first message. Only `thread_create`'s first prompt may set it.

## Delivery table

`decision.ts` decides from the target's phase at admission:

| Target | `auto` (default) | `steer` | `follow_up` |
| --- | --- | --- | --- |
| idle | start a turn | `not_steerable` | start a turn |
| mid-turn | steer the running turn; queue if the engine reports no turn id | steer if `expected_turn_id` matches, else `turn_conflict` | queue |
| waiting on a question, compacting | queue | `not_steerable` | queue |
| offline | `queued_offline` | `turn_conflict` | `queued_offline` |

- `DEFAULT_THREAD_DELIVERY` (`../contracts/constants.ts`) is the only default. Do not add another copy of it.
- An `auto` send must not fail because a turn ended first; it takes the lane the target has at that moment.
- `held_draft` means the user is composing. Nothing is enqueued and the pass stops there, so later rows cannot overtake the held one.
- When an idle session wakes, its waiting steer and `auto` rows join one turn. Each follow-up with a reserved turn id then gets its own turn, in order.
- A question's answer never travels as a delivery.
- Tool results name `started`, `steered` and `queued` as `new_turn`, `steer` and `follow_up` (`result.ts` `turnDeliveryKind`); the store keeps the engine's names.

## Limits

The limits are constants of the protocol in `constants.ts`, not settings. The ones that surprise people:

- The pair loop guard allows a burst of 8 sends from one sender to one target, then one every 5 s. It is always on and is the only stop for a loop between two sessions. There is no built-in hop or per-turn limit; a hop limit exists only when the user sets `threads.chainCountLimit`, and a chain may return to an earlier session. A session sending to itself is `loop_detected`.
- Backlog is counted per lane (`backlog.ts`): 128 messages or 1 MiB for `auto` and follow-up, and a separate 16 messages or 256 KiB for steers, so queued follow-ups never block a steer. Rows the session took but has not written still count. An empty lane always accepts one delivery.
- Expired queued rows, and expired rows whose claimant is dead, must not count toward the backlog. Otherwise a target that is not running stays full for good.
- `collapse_key` replaces the sender's earlier queued row, or is absorbed by one the session already holds. It works on this device only.
- A queued row expires after 24 h. An intake row (`ledger_id` set) is left to the target's `reconcile`, which first checks whether it already reached the transcript.
- Retention removes at most 256 rows per table in a sweep and runs inside an existing write transaction, never when the store opens. Open deliveries, and deliveries a receipt points at, are never pruned.

## Store

- `store-worker.ts` is the only code that opens the database. `store.ts` is an async facade, so no store call blocks a session's event loop. The worker runs one request at a time and retires after a minute idle.
- An operation gives up on the write lock with `gateway_lock_wait_exceeded` before 30 s in total, so a suspended lock holder cannot stall the worker. A caller that must not give up, the drain, arms one retry outside the worker.
- The schema version is the length of `GATEWAY_MIGRATIONS`. Append a migration and never edit a shipped one. Declare its entry in `GATEWAY_READER_FLOORS`: keep the floor when older code can still use the store, or raise it to the new version when the meaning of an existing column changes.
- Opening a current store takes no write lock. A step that rebuilds a table must be listed in `GATEWAY_TABLE_REBUILDS`.
- `bindings`, `outbox`, `outbox_cursors` and `completion_arms` are unused by the gateway but stay in the schema for older builds and for extensions importing old routes (`tx.bindingFor`). Dropping them is tracked in #14859.
- Opening a store from a newer schema fails before any write. Report it through `gatewaySchemaRefusal` (`../errors.ts`).
- The worker is a sidecar, `gateway-store-worker.mjs`, beside `omo.js`. A standalone SDK passes `workerModuleUrl`.

## Claimant liveness

- A claim records pid, start time and instance. `isClaimantDead` treats a live pid with an unreadable start time as alive, because a false "dead" would admit the row twice.
- Windows has no `ps`, so the check there rests on the pid alone and a reused pid passes for the original claimant. Add a real start-time source before widening Windows support.

## Store extensions

Connectors add operations through `store-extensions.ts`. The rules in `extension-registrations.ts` are security boundaries:

- A session-callable op declares a closed object schema and must not declare `caller_session_durable_id` or `caller_created_target`. The store stamps both, and arguments carrying either are refused.
- `caller_created_target` is stamped only when the store records that the caller opened the target. Otherwise it is omitted, never `false`.
- The session channel refuses an empty caller and `UNKNOWN_CALLER`.
- The public `extensionCall` refuses every declared op, status op and expire op with `caller_not_allowed`. Those run only on the session channel, with the caller the engine resolved. An `internal` op gets no tool but has the same protection.
- The refusal is by export name, so do not export the same function under a second name.
- Tools are registered as `ext_<extension>_<toolName>`, so they cannot take a core tool's name. A schema keyword the worker cannot check is refused at registration, never skipped.
- The newest registration of a name wins. A restarted worker replays its own registrations with their original time, so it never overwrites a newer one from another process.
- A persisted module is imported only from an existing `file:` URL ending in `.js`, `.mjs` or `.cjs`. A worker caches an imported module until it restarts, so register an upgrade at a new URL. Do not cache a failed import; the next call must try again.
- An op's transaction offers SQL only. Its wake file is touched after commit; a failure there is logged and does not fail the call.
- Check `await_request_id` against its fixed pattern before building any path from it, because it names a file.
- An awaited op arms the file watch before the first status read, and rechecks the wake file every second in case the watch drops an event. A refused status read does not end the wait. `await_unresolved` means the request may still complete.

## Backlog transfer

`store-backlog-transfer.ts` cancels or moves a session's queued rows without loading the session, for a script or a person only. It refuses a source that is mid-turn. `caller` is a recorded label, not an authority.
