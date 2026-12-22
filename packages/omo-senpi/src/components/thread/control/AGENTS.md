# thread controls

The bodies of create, close, restart, interrupt, rename, retract, model and reasoning, shared by the tools and the SDK, and the receipt protocol around them.

## Structure

- `locate.ts` `locateControl` is the only place a control reads which device holds a thread. It returns a `SessionControl` (`port.ts`): `local-control.ts` for this device, `relay-control.ts` for another one. Do not add a device branch after that point; put the difference behind the port.
- `create.ts` `createThread` is the one create body, over the `SessionHost` port (`session-host.ts`): `local-session-host.ts` or `relay-session-host.ts`. Placement is decided earlier, in `../remote/plan-create.ts`.
- `rename.ts` is separate from `operations.ts` because the `omo remote` verbs import `operations.ts` and must not pull in address resolution.
- A thread no engine holds is `not_resumable` for every control except close.

## Create

- A new thread needs a prompt or a name. A name that matches another thread on the target device is `name_conflict`; nothing in the family adds a suffix.
- The new thread's approval mode is the creator's own or one that allows less, never more (`create-launch.ts`). Opening an existing session does not change its mode.
- The new thread's id is derived from the caller and the idempotency key, so a retry finds the thread an earlier attempt made. When a thread may exist that cannot be found, answer uncertain instead of opening a second one.
- With no account to hold an alias, the alias becomes the thread's local name and the result says so with `alias_scope: "local"`. Opening an existing thread by alias still needs the account.
- `prompt_not_started` means the thread exists but its first prompt did not run. The recovery is to read and then send, never to create again. A prompt already queued behind a turn, hold or wake counts as accepted, and resending it would deliver it twice.
- `fork_from` depends on the engine capability `open_session_fork`.

## Close and retirement

`close-ladder.ts` is the only close sequence, on both legs.

- A close must not drop an unread message unless the caller passes `force`. The default unload does not interrupt. It interrupts only on an engine with `unload_refuse_deliveries`; otherwise the close is refused, because an older engine would drop the messages silently. A capability read that fails counts as lacking it.
- `graceful` is one record of its own and never falls back to an interrupting unload. It excludes `force`, and `wait_ms` is valid only with it. An engine without `unload_graceful` is refused before anything is sent.
- A terminal's thread closes only with `graceful`, and the terminal then exits. Never send `close_session` to a terminal.
- `close_session` is only for a session with no file yet. It releases this client's hold, so a `get_state` probe follows; a session that still answers is `foreign_live_owner`.
- Every close sends an `effectId`. The holder's transcript then records the close, and its wake sweep will not reopen the session.
- Closing retires the thread (`close-located.ts`, `../retired.ts`), also when nothing was running it. A retired thread takes no send, wake or implicit reopen: a send is `target_retired`. Only an explicit `thread_create({ thread })` lifts this.
- Rows queued before a close settle as `target_closed`, and rows queued after it as `target_retired`. Settle them before any wake, so a close is never undone by an older message.
- Closing a thread that is not running is refused while this device's gateway holds queued messages for it. `force` or `graceful` drops them and lists them in `dropped_deliveries`.

## Restart

- A restart unloads with `record: false` and does not retire the thread, so messages held for it stay queued and are read once after it reopens.
- A thread with a turn, a compaction, queued engine messages or background work is `turn_active` unless `interrupt` is set. Work that survives the interrupt still refuses the restart.
- A terminal-held thread cannot be restarted from outside. A reopen that came back on an older engine is `not_applied`.

## Model and reasoning

- `set-model.ts` reports what the holder's state shows after the switch, not what the set call answered: `applied`, `after_compaction`, `partial_commit` or `not_applied`. A state that cannot be read is `idempotency_uncertain`.
- `not_applied` means the request is not in effect and is safe to repeat. A plain switch reads no earlier state, so do not claim that nothing changed.
- A held (cached) catalog may decide only an exact `provider/id`. Any other pattern is matched on a fresh catalog.
- Do not send the thinking level while the old model is still in effect. The caller sets it once the switch lands.
- A refused level rolls the model back. If the rollback cannot be confirmed, answer `partial_commit`.
- `thread_set_reasoning` changes only the addressed session. Always send the engine scope `turn` (`SESSION_ONLY_THINKING_SCOPE`), whatever scope the caller named; any other engine scope rewrites the level the device remembers for that model.

## Waiting for a turn

`wait-settled.ts` ends a wait on an observed turn end, never on an idle snapshot, because a run that just started can still read as idle. A session that shows no run for the quiet window settles without a `turn_id`. It follows a watch and does not poll. On this device the watch only observes; it must not attach, or it would hold the session and reset the host's idle window.

## Receipts

- A repeat under the same key and arguments replays the first answer for 30 days. Different arguments are `idempotency_conflict`.
- When a side effect throws after dispatch, keep the receipt as uncertain. Deleting it would allow a silent second effect. Release a receipt only when nothing was sent or changed (`unacted`).
- A `prepared` receipt left by another process is uncertain and is not retried. Only the operations in `RETRIES_UNCERTAIN` (create and model switch) may run again, because their repeat cannot act twice.
- `thread_send` and `thread_handoff` do not use these tool receipts. See `../gateway/AGENTS.md`.
- `ControlRefusal` is the call's answer and is recorded like one; any other throw is a transport failure.
