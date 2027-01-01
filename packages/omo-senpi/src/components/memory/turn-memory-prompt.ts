import { markMemoryBlock, replaceMemoryBlock } from "@oh-my-opencode/memory-core"

// Rebuild from the pinned block every turn. A custom message would enter the session history.
export function turnMemoryPrompt(systemPrompt: string, identity: string, block: string): string {
  return replaceMemoryBlock(systemPrompt, markMemoryBlock(identity, block))
}
