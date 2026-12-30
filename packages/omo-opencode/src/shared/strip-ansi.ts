const ANSI_PATTERN = new RegExp(
  ["\\x1b\\[[0-?]*[ -/]*[@-~]", "\\x1b\\][^\\x07\\x1b\\x9c]*(?:\\x07|\\x1b\\\\|\\x9c)", "\\x1b[@-_]"].join("|"),
  "g",
)

export function stripAnsi(text: string): string {
  return text.includes("\x1b") ? text.replace(ANSI_PATTERN, "") : text
}
