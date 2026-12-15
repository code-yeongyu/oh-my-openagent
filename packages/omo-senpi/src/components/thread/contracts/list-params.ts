import { Type } from "typebox"

import { IdempotencyKey } from "./fields"

export const ThreadListParams = Type.Object({
  all_scope: Type.Optional(
    Type.Boolean({
      description:
        "List this machine's threads from every workspace; the default returns only the caller's workspace here. The account's other devices' threads are always listed.",
    }),
  ),
  state: Type.Optional(
    Type.Array(
      Type.Union([
        Type.Literal("opening"),
        Type.Literal("running"),
        Type.Literal("idle"),
        Type.Literal("held"),
        Type.Literal("unknown"),
        Type.Literal("inactive"),
        Type.Literal("archived"),
      ]),
      {
        minItems: 1,
        description:
          "Thread states to list: opening (not yet ready for controls), running, idle, inactive (no engine holds it) or archived; the default lists every state but archived.",
      },
    ),
  ),
  children_of: Type.Optional(
    Type.String({
      minLength: 1,
      description:
        "List only the threads this thread opened (a row's created_by.thread). Each listed row names its opener as created_by.",
    }),
  ),
  query: Type.Optional(
    Type.String({
      minLength: 1,
      description:
        "List only the threads whose thread value, name, alias or folder (cwd) contains this text, ignoring case. Also accepted as search.",
    }),
  ),
  limit: Type.Optional(
    Type.Integer({
      minimum: 1,
      description: "List at most this many threads, in listing order; rows_omitted counts the rest.",
    }),
  ),
  idempotency_key: IdempotencyKey,
})
