# threads on other devices

Reaches sessions on the account's other devices through this device's device service. The port implementation is `packages/omo-senpi/src/components/remote/port/`; this directory holds the port types (`ports.ts`) and everything the thread tools build on them.

## Loading and availability

- `default-remote.ts` builds the surface for every launch, but its clients load on first use. The tool side imports `lazy-ops.ts`, never the modules behind it.
- With the device service off or signed out, threads on this device work as if there were no remote surface.
- `remoteReady` (`remote-ops.ts`) names the cause of a refusal: `device_service_unavailable`, `signed_out`, `relay_requires_paid_plan` or `device_unavailable` with the state. Use it instead of testing states yourself.
- `service_degraded` with the detail `streams_not_ready` still allows calls (`heldHere`). Every other degraded state refuses.
- A plain `thread_list` stays quiet when no relay is set up here. A missing alias is reported as unknown (`aliases_unavailable`), never as "holds none".

## Sending

`relay-transport.ts` sends one `admit_external_message` that carries the same rendered text a delivery on this device gets.

- The receiving engine stamps the origin device from the connection. The device named in the message text is the sender's own claim, not proof.
- An engine without the record answers `unsupported`. Never fall back to `prompt` for a session's send.
- A person's or script's send (`person` sender) uses the engine's `prompt` record instead, because that user owns the session. It needs a running session. A `cli` sender is refused `sender_not_allowed`.
- For an `auto` steer whose turn has ended, re-send once as a follow-up with the same delivery id.
- A `held_draft` answer is re-sent in the background for about half an hour, always with the same delivery id and outside the call's budget. If an explicit steer then fails, revise the settled receipt so a retry reads the refusal.
- The hop count continues the chain the caller consumed. `chain_count_limit` is the other user's own setting; no update fixes it.
- Show a refusal reason from another device only when it has the shape of a machine code. Escape any other text that device supplied.

## Uncertain and busy answers

- An answer lost after a command left this device is uncertain. Do not say that nothing changed and do not retry the command automatically.
- `delivered_unconfirmed` is only for a command the relay is known to have accepted. Without that evidence the answer is `idempotency_uncertain`.
- `undispatched.ts` lists the refusals that prove no engine took the command. Only those release the receipt for a fresh retry under the same key.
- `route_unlisted` from a device that does not say whether it runs the session is a busy host, answered with a retry delay. It does not prove that the session stopped.
- The listing lags closes and reopens. For a row that is not live, ask its holder (`find-session.ts`) before choosing a path. `closed-rows.ts` keeps the threads this surface closed from reading as live.
- A cached row of a device that did not answer this round is a snapshot, never proof that the session runs.

## Budgets

- One tool call has a 50 s budget (`../../call-budget/call-deadline.ts`), inside the 60 s a host-tool bridge allows. Every remote wait, attach and create shares it.
- A `thread_read` wait leaves 15 s for the read that follows.
- Run background work through `outsideCallDeadline`.

## Watches and attaches

- `attach-pool.ts` keeps one attach per remote session, counted by its holders, and drops it 600 s after the last one leaves.
- `remote-watch.ts` re-attaches with 1 s to 30 s backoff and resynchronizes from a fresh `get_state`, never a replay. Its queue is bounded; an overflow keeps the newest status and forces one resync.
- `monitor-source.ts` serves senpi's `monitor` for `<device>/<session>` and `<device>/*` targets.

## Reading a transcript

- `transcript-tail.ts` pages `get_entries` and refreshes with `since`, so an unchanged transcript costs one empty page. It never fetches the whole transcript.
- Project the entries with the engine's own projector along the leaf the holder names, so the messages match `get_messages` exactly. The CLI has no projector and reads `get_messages`.
- A device whose engine lacks `get_entries` uses `get_messages` from then on. A page refused for its size or fields does so for that read only.

## Create and aliases

- `plan-create.ts` places a create. An id or alias opens that session wherever it is and never combines with `device`. A folder on another device must be absolute (`create-folder.ts`).
- Work the relay cannot carry runs through `far-request.ts`: a short-lived session there makes one `extension_request`. Worktrees use it.
- An alias failure after a create still answers with the created thread named, so it is not orphaned.
- `AliasRegistry` (`alias-port.ts`) is a frozen port that the account service implements.
- `held-answers.ts` lists sites that keep an older answer on purpose. The list only shrinks, and `held-answers.test.ts` enforces it.
