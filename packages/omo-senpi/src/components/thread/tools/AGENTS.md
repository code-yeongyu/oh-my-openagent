# thread listing, reading and rendering

Helpers that turn host and store facts into what a model or a person sees. It also covers the sibling readers `../reader.ts`, `../paged-reader.ts`, `../local-entry-page.ts` and `../read-budget.ts`.

## Rows

- `thread-row.ts` `threadRow` is the only public shape of a thread. Add a field there, and keep endpoint internals out.
- `thread-state.ts` holds the one state rule: archived wins, then a thread no engine holds is `inactive`, then the engine's activity. A thread has no `online` state; that belongs to a device. The `status` field is deprecated.
- An engine that reports no field reads as unknown or as the documented default. Do not infer activity from a pid, a socket file or a recent write.
- Receipts live for 30 days, so `currentResult` converts results stored by older builds. Extend it when a result shape changes.
- Apply scope, state and `query` filters before `limit`, so `rows_omitted` counts only matching threads.
- When an endpoint or device did not answer, mark the listing `incomplete` and keep its threads with a note. Never drop them silently.
- The disk scan for inactive threads is bounded (`../disk-list.ts`) and says so with `inactive_truncated`.
- A store that cannot be read leaves a listing or read whole and names the problem in its own field.

## Reads

- The result names its source. On the file path, `source_incomplete` is true exactly when no live host holds the session.
- A tail read scans at most 1 MiB backward from the end of the file, so its cost does not grow with the transcript. Status only stats the file.
- When the tail window has no renderable message, `message_too_large` carries `details.next_cursor`. Following it scans forward in bounded pages.
- An empty session file is an empty transcript, not an error.
- `takeWithinBudget` is the one byte-budget rule. A first read fills the budget from the newest entry backward, so a small budget still ends at the latest message.
- Cursors are bound to the transcript they came from. A changed file or a different branch is `cursor_stale`.
- A live local read pages entries, at most 8 pages and 4 MiB, before any whole-transcript read.

## Rendering

- `render.ts` draws the TUI rows only. The model-facing content is `internals.ts` `output`; do not change one to fix the other.
- Escape text that came from another device or a peer session before showing it.

## Permissions

- `local-permission.ts` avoids a second approval for a call that provably stays on this device, because the eval cell was already approved. Only `self` or the exact id of a session file held here counts as proof. A name or alias can resolve to another device, so it still asks, and so does claiming an alias.
- `reply-permission.ts` approves a reply without a prompt when it names a consumed delivery's sender by exact id or stated name. The send step still checks that the address resolves to that sender.
- `allow` and `deny` rules win over both shortcuts.

## Extension tools

- `extension-tools.ts` registers the store extensions' declared ops at each `session_start`, and opens no store when none exists. A new declaration appears from a session's next start.
- Registration is asynchronous. Keep returning its promise from the `session_start` handler, so the engine can wait for it.
- A tool never replaces one the session already has. If two declarations compose the same name, neither is registered.
- The caller comes from the engine context and must match a durable id in the address book. Never take it from the arguments or accept a routing id.

## FAP tools

- `harnesses.ts` never returns the launcher path, which would name the user's home directory.
- `devices.ts` names devices by account name only, with no id, address or host name.
