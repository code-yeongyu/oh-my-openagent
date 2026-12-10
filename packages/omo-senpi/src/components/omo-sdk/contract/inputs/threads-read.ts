import { Type, type Static } from "typebox"

import { DevicesParams, HarnessesParams, ThreadListParams, ThreadReadParams } from "../../../thread/contracts/params"
import { DeadlineMs, PositiveInteger, SendAnchor, Thread } from "./thread-fields"

// The reading calls of first-party design 6.1. thread_read is three branches (7.2), each its own call taking the part
// of the tool schema that branch reads.
const AllScope = ThreadReadParams.properties.all_scope

export const ThreadsList = Type.Object({
  ...ThreadListParams.properties,
  workspace: Type.Optional(Type.String({ minLength: 1 })),
  device: Type.Optional(Type.String({ minLength: 1 })),
  project: Type.Optional(Type.String({ minLength: 1 })),
  name: Type.Optional(Type.String({ minLength: 1 })),
  archived: Type.Optional(Type.Boolean()),
})

export const ThreadsResolve = Type.Object({
  address: Type.String({ minLength: 1 }),
  all_scope: AllScope,
  workspace: Type.Optional(Type.String({ minLength: 1 })),
})

const ThreadsReceipt = Type.Object({
  ...Type.Pick(ThreadReadParams, ["thread", "all_scope", "deadline_ms"]).properties,
  ...Type.Required(Type.Pick(ThreadReadParams, ["delivery_id"])).properties,
})

type Transcript = Omit<Static<typeof ThreadReadParams>, "delivery_id"> & { delivery_id?: never }
type Receipt = Static<typeof ThreadsReceipt> & {
  [K in Exclude<keyof Transcript, keyof Static<typeof ThreadsReceipt> | "delivery_id">]?: never
}

/** delivery_id selects a receipt, not a window into a transcript. Keep the common property inventory for projections. */
export const ThreadsRead = Type.Unsafe<Transcript | Receipt>({
  ...ThreadReadParams,
  anyOf: [
    {
      ...Type.Omit(ThreadReadParams, ["delivery_id", "wait_ms"]),
      not: { anyOf: [{ required: ["delivery_id"] }, { required: ["wait_ms"] }] },
    },
    {
      ...Type.Omit(ThreadReadParams, ["delivery_id"]),
      required: ["thread", "wait_ms"],
      not: { required: ["delivery_id"] },
    },
    { ...ThreadsReceipt, additionalProperties: false },
  ],
})

export const ThreadsEntries = Type.Object({
  thread: Thread,
  since: Type.Optional(Type.String({ minLength: 1, description: "An entry id: entries after it." })),
  before: Type.Optional(Type.String({ minLength: 1, description: "An entry id: entries before it." })),
  tail: Type.Optional(PositiveInteger),
  limit: Type.Optional(PositiveInteger),
  max_bytes: Type.Optional(PositiveInteger),
})

export const ThreadsMessages = Type.Object({ thread: Thread })

export const ThreadsGet = Type.Object({ thread: Thread })

export const ThreadsWait = Type.Object({
  thread: Thread,
  from: SendAnchor,
  until: Type.Optional(Type.Union([Type.Literal("idle"), Type.Literal("done")])),
  deadline_ms: DeadlineMs,
})

export const ThreadsLocate = Type.Object({ thread: Thread, all_scope: AllScope })

export const ThreadsHarnesses = HarnessesParams

export const ThreadsDevices = DevicesParams
