import { markMemoryBlock, replaceMemoryBlock } from "@oh-my-opencode/memory-core"

// Rebuild from the pinned block every turn. A custom message would enter the session history.
export function turnMemoryPrompt(
  systemPrompt: string,
  identity: string,
  block: string,
  ...notes: (string | undefined)[]
): string {
  const content = [block, ...notes.filter(Boolean)].join("\n")
  return replaceMemoryBlock(systemPrompt, markMemoryBlock(identity, content))
}
