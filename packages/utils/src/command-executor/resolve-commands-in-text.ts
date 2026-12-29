import { executeCommand } from "./execute-command"
import { findEmbeddedCommands } from "./embedded-commands"

/**
 * Replaces every !\`command\` of the text by its output, and the text around them by what `resolveRest` makes of it.
 * Only the given text is read for commands: outputs and referenced files are inserted as they are.
 */
export async function resolveCommandsInText(
  text: string,
  resolveRest: (part: string) => Promise<string> = async (part) => part,
): Promise<string> {
  const matches = findEmbeddedCommands(text)
  const parts = matches.flatMap((match, index) => [
    resolveRest(text.slice(matches[index - 1]?.end ?? 0, match.start)),
    executeCommand(match.command).catch(
      (error: unknown) => `[error: ${error instanceof Error ? error.message : String(error)}]`,
    ),
  ])
  parts.push(resolveRest(text.slice(matches.at(-1)?.end ?? 0)))
  return (await Promise.all(parts)).join("")
}
