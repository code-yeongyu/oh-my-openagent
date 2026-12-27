# thread address resolution

Turns the text a caller passes as `thread` into one thread on one device. This directory is the stateful half; the grammar, the matching ladder and the device resolver are in `packages/thread-address-core`, shared with the desktop app. It also covers the sibling files `../addressing.ts` (scope, fuzzy ranking, name comparison), `../address-book.ts` (this device's entries) and `../workspace-root.ts`.

## Entry points

- Callers use `resolve` (`contract.ts`). Tools, the SDK and the CLI must not call `resolveAddress`, `resolveTarget`, `matchThread` or a device resolver themselves; `script/address-purity-rules.ts` enforces it.
- Code in `omo.js` imports only `lazy.ts`. The resolvers and their refusal texts ship in the thread client sidecar.
- One resolution reads the account at most once: one status, one roster, one listing round. Pass the earlier read along instead of reading again.

## Ladder

The first step that matches decides:

1. Exact durable id.
2. Session id alias (a routing id or another device's listing key).
3. Account alias. It is account-wide and never workspace-scoped.
4. Normalized name (NFKC, trimmed, lower case, whitespace collapsed) over the visible entries.
5. Unique durable-id prefix of at least 8 hex characters.

- Several matches at one step are `ambiguous_target` with candidates. Never pick one.
- A send excludes its own caller from the prefix step. UUIDv7 ids created within about a minute share their first 8 hex characters, so a prefix could otherwise reach the sender.
- `<device>/<thread>` looks only at that device's threads. A name may contain `/`, so when the first part names no device, or that device misses on a part that is not an id, the whole text is tried as a bare address.
- A bare id that matches only a session file here is still checked against the account, because another device may be running that thread.
- A thread id nothing lists is probed once on each online device. A device that stays silent is asked once more alone.

## Scope

- Two paths share a workspace when they are in the same git work tree; linked worktrees are separate workspaces. Outside git, their real paths must be equal.
- Scope applies to this device only. Threads on other devices belong to the account and are always visible.
- A thread that exists here outside the caller's workspace is `scope_denied`, never `not_found`, for ids and names alike.
- A scoped lookup with no known workspace root is `caller_context_missing`.
- `gitWorktreeRoot` caches results for the process. Do not add a git call per thread to a listing.

## Honest misses

- When a device did not answer the listing round, a miss is `device_unavailable`, not `not_found`, unless a probe settled it.
- When the relay is connected but this device still holds the answers (`streams_not_ready`), the cause is `local_relay_not_ready` on this device. Do not describe the other devices as slow.
- An alias holder that its online device cannot map to a session is `not_found`, never `device_offline`.
- An alias registry that cannot answer counts as no alias match during resolution. Names and ids still resolve.

## The caller's own thread

- `self`, the caller's durable id and the caller's exact name all reach the caller. Fuzzy matching never does.
- `UNKNOWN_CALLER` stands for a missing identity. It must never match an entry, even one whose id is that string.
- An approved reply resolves only to the sender of the consumed delivery, on that sender's device. Any other hit is `reply_target_mismatch`.
- The reply grant widens only a `scope_denied` refusal, and an id prefix never counts as a reply. A sender that was renamed is found by its recorded id, not by a similar name.

## Fuzzy handoff

- Only `thread_handoff` with `match: "fuzzy"` ranks. The exact ladder runs first, and an exact ambiguity is returned as it is.
- A match needs a score of 0.72 and a lead of 0.08. Name weighs 1.0, preview 0.85 and folder name 0.70, so a folder name alone can never be accepted. This is deliberate.
- Local, live remote and ended remote candidates are ranked together, so that a tie between them is ambiguous. More than 500 candidates is refused rather than cut. Ended remote rows that cannot contend (`fuzzyContenders`) are left out first, so account history does not trip the cap.

## Address book

- It keeps no state between calls. A dead endpoint's threads come from its reservations and session files, marked with an `error_note`. A workspace scan's copy of the same file must not replace that record.
- `findDiskSessions` finds an id from the file name without opening a transcript. Names are read only in the caller's workspace directories unless `all_scope` is set.
- `readSessionFacts` reads the first and last 64 KiB of a file plus a bounded final line. Keep listings on it; only `thread_read` reads more. A listing on the event loop uses the async variant, one file at a time per endpoint, so many claims cannot exhaust file descriptors.
- A title is the name, else the start of the first user message, never the id.
