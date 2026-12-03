/**
 * Field names a thread tool accepts in place of its own, each naming the same thing (#15073). The fleet census of refused
 * calls found agents reaching for the names the core tools and the other thread tools use: `tail` on thread_read, `mode`
 * on thread_send like the thread SDK, `thinking` on thread_create. `parseThreadParams` rewrites each alias to its field
 * before validation, for every caller of the schema; an alias given together with its field and a different value is
 * refused, so an alias is never dropped silently. A required field has no alias: the host validates the declared schema
 * before the tool runs, so a call without the field never reaches this map (`thread_send` `text`, `thread_set_reasoning`
 * `reasoning` stay refusals that name the corrected call).
 */
export const THREAD_PARAM_ALIASES: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  thread_create: {
    message: "prompt",
    title: "name",
    mode: "delivery",
    thinking: "reasoning",
    thinking_level: "reasoning",
  },
  thread_list: { search: "query" },
  thread_read: {
    tail: "limit",
    lines: "limit",
    count: "limit",
    last: "limit",
    limit_bytes: "max_bytes",
    bytes: "max_bytes",
  },
  thread_send: { mode: "delivery" },
  thread_handoff: { mode: "delivery" },
  thread_rename: { title: "name" },
}
