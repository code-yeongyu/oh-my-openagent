/** How the engine reads the text of a prompt, in-process and over RPC. */
export type MessageTextOptions = {
  /** `false`: a leading `/` neither runs a command nor expands a saved prompt. */
  readonly expandPromptTemplates?: false
  /** A leading `/name` that names nothing goes to the model instead of being refused. */
  readonly unknownCommandAsText?: true
}

/**
 * A parent's message to its child is text for the model: it never runs a command of the child's own session, such as
 * `/goal pause`. These are the prompt options that say so, or `undefined` for a text the engine cannot take for a
 * command: it looks for one only when the first character is `/`. Skills (`/skill:name`, `$name`) stay expanded. A task's
 * first prompt is not a message and keeps the engine's defaults.
 */
export function slashTextOptions(text: string): MessageTextOptions | undefined {
  if (!text.startsWith("/")) return undefined
  return text.startsWith("/skill:") ? { unknownCommandAsText: true } : { expandPromptTemplates: false }
}
