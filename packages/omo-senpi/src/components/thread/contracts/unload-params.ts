import { Type } from "typebox"

import { AllScope, IdempotencyKey, ThreadAddress } from "./fields"

/**
 * The SDK's `threads.unload` (design 6.2): no agent tool takes it, because an agent ends a peer through the close ladder
 * (`thread_close`), so it stays out of `threadToolParamSchemas`. Its own module, outside the contracts barrel: a schema
 * is built when its module is evaluated, so only the SDK paths that parse an unload (sdk-core/controls.ts, the root's
 * contract) carry it, and `omo.js`, which takes none, does not (#14951).
 */
export const ThreadUnloadParams = Type.Object({
  thread: ThreadAddress,
  interrupt: Type.Optional(Type.Boolean({ description: "Stop the running turn first." })),
  force: Type.Optional(
    Type.Boolean({ description: "Unload past other clients holding the session and its published extension work." }),
  ),
  clear_queue: Type.Optional(
    Type.Boolean({ description: "Drop the queued input instead of keeping it for the reopen." }),
  ),
  children: Type.Optional(
    Type.Union([Type.Literal("refuse"), Type.Literal("detach")], {
      description: "refuse (the engine's default) refuses while child tasks work; detach leaves them running.",
    }),
  ),
  all_scope: AllScope,
  idempotency_key: IdempotencyKey,
})
