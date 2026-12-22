# thread core

The thread operations behind every surface. Add behavior here or in the module that owns it, not in `../tools.ts`, `../sdk.ts` or the CLI.

## Layers

- `session/` serves an agent session: `../tools.ts` binds it through `../../omo-sdk/session-entry.ts` with the engine's caller id. `session/execution.ts` wraps every call with parsing, receipts, the host view and the call budget.
- Read the caller's id from the execution context on every call. Never capture it at registration, or one session could act as another.
- `index.ts` `createThreadCore` serves scripts and people through the omo SDK root (`../../omo-sdk/`), as principal `cli:<uid>`.
- `../sdk.ts` `createThreadSdk` is a compatibility facade over that root, shipped as `runtime/thread-sdk/sdk.js`. Keep its field names and refusals as they shipped. Its send takes `text` and `mode`, and an unknown key is refused by name.
- The SDK never starts a host and never acts as a session. `self` is `caller_context_missing` there, and a thread it creates records no creator.

## Execution order

- A call that was already cancelled does nothing, not even a receipt.
- A mutation first looks its key up, and admits the receipt only when its first write is ready. Reach every write through `callMutation` or `preparesMutation`; this is how a call cancelled in between is proven to have changed nothing.
- A timeout before dispatch releases the key. A timeout after dispatch is `idempotency_uncertain`, and the late result still settles the receipt.
- Reading a `delivery_id` receipt happens before any host view, so it wakes nothing.

## Sends

- `../sdk-send.ts` `sendThread` is the one road for tools, handoffs and the SDK. It resolves the target and then calls the pipeline.
- A session must name the turn it steers. An empty caller identity cannot send.
- `send-book.ts` scopes a named key by thread, key and sender class, so the same key delivers once across the tools, the SDK and the CLI. Connectors and services have their own classes, because a less trusted caller must not claim or probe another class's keys.
- A refused send wrote nothing, so its key runs again. An uncertain one is recorded and replayed.
- A reply to the sender of a consumed delivery needs no `all_scope`. Every other thread outside the workspace does.

## Failures

- `failures.ts` `thrown` is the one mapping from a thrown error to a typed failure. An identity refusal answers its fixed sentence only, never a socket or key path. An unexpected error answers `internal_error` and goes to `onUnexpected`.
- `backlog.ts`, `handOver` and `setMetadata` are facade internals. The omo SDK root serves the backlog transfer to a script or a person only; do not expose it as a tool.
