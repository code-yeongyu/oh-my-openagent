## 2026-11-30 - MCP conformance batch O (D-63..D-72)

HTTP authorization follows the server's responses: `oauth-fetch.ts` sets
`Authorization` per request, refreshes on 401 and then signs in with the
`WWW-Authenticate` challenge, and steps up on 403 `insufficient_scope`, each
resent once. The error-text handlers in `oauth-handler.ts` and the manager's
auth retry branches are removed. The 2026-07-28 path mirrors `x-mcp-header`
arguments into `Mcp-Param-*`, drops tools with invalid annotations, and answers
HeaderMismatch with one re-list and one resend. An unanswered `server/discover`
falls back to legacy after 2 s instead of 30 s.

## 2026-10-22 - Preserve notice state across reconnects (#10693)

The manager reuses its environment policy after disconnectAll, so closing its
watcher preserves bounded pending handles and notice deduplication. Ambient token
rotation still rematerializes the environment without repeating an unchanged
notice. The existing authority test exposed and verifies this regression.

## 2026-10-22 - Identify both vendored grant-store sources (#10693)

The header names senpi c7ac4b1a86 for formatting and 1cbe1594e for the Windows
rename-retry hunk. No runtime behavior changes.

## 2026-10-22 - Bound pending environment grant handles (#10693)

A replacement notice invalidates previous handles for the declaration. At most
128 handles are retained; evicted identities can issue a fresh notice. A grant
rechecks handle validity after asynchronous declaration validation before writing.

## 2026-10-22 - The vendored grants store refuses a write after a lost lock (#10693)

`env-grants-store.ts` takes senpi's lost-lock refusal (senpi b1b11bcde0): its proper-lockfile lock passes its own `onCompromised`, which never throws and only records the loss. Every rename attempt, including each Windows retry, refuses with `GrantsLockLostError` (code `ELOCKLOST`) once the lock was lost, leaving the old file and no temporary file, and a lost lock is not released. Before this the copy used proper-lockfile's default handler, which throws from a heartbeat timer. Tests in `env-grants-store.test.ts` (lost before the write; lost during a Windows backoff) fail on the earlier copy.
