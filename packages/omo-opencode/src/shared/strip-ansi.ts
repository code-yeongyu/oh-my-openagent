const ANSI_PATTERN = new RegExp(
  ["\\x1b\\[[0-?]*[ -/]*[@-~]", "\\x1b\\][^\\x07]*(?:\\x07|\\x1b\\\\)", "\\x1b[@-_]"].join("|"),
  "g",
)

export function stripAnsi(text: string): string {
  return text.replace(ANSI_PATTERN, "")
}
