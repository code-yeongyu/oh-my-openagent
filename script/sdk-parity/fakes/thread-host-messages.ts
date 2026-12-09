export const PAGED_MESSAGES = 6

/** A linear session of `count` message entries, m0 the root, alternating user and assistant. */
export const pagedEntries = (count: number) =>
  Array.from({ length: count }, (_, index) => ({
    type: "message",
    id: `m${index}`,
    parentId: index === 0 ? null : `m${index - 1}`,
    timestamp: new Date(Date.UTC(2026, 10, 1) + index * 1000).toISOString(),
    message: { role: index % 2 === 0 ? "user" : "assistant", content: `message ${index}`, timestamp: index },
  }))

/** `n` messages, as a stated `{items: n}` asks get_messages to answer. */
export const messagesOf = (result: unknown) => {
  const count = Reflect.get(Object(result), "items")
  return Array.from({ length: typeof count === "number" ? count : 0 }, (_, index) => ({
    role: index % 2 === 0 ? "user" : "assistant",
    content: `message ${index}`,
    timestamp: index,
  }))
}
