/** The streamed `message_update` whose event opens a tool call, before any argument arrives. */
export function toolCallStart(toolName: string) {
  const partial = {
    role: "assistant",
    content: [
      { type: "text", text: "delegating" },
      { type: "toolCall", id: "call-1", name: toolName, arguments: {} },
    ],
  }
  return {
    type: "message_update",
    message: partial,
    assistantMessageEvent: { type: "toolcall_start", contentIndex: 1, partial },
  }
}
