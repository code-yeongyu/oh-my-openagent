import type { AgentConfig } from "@opencode-ai/sdk"
import type { AgentMode, AgentPromptMetadata } from "./types"
import { createAgentToolRestrictions } from "../shared/permission-compat"

const MODE: AgentMode = "subagent"

export const EXPLORE_PROMPT_METADATA: AgentPromptMetadata = {
  category: "exploration",
  cost: "FREE",
  promptAlias: "Explore",
  keyTrigger: "Cross-module search or unfamiliar dependency → run `explore` in the background",
  triggers: [{ domain: "Research", trigger: "Trace local code or verify external behavior against primary sources" }],
  useWhen: ["Unfamiliar code paths", "Library APIs, upstream implementations or change history"],
  avoidWhen: ["Known file or single local lookup"],
}

export function createExploreAgent(model: string): AgentConfig {
  const restrictions = createAgentToolRestrictions(
    ["write", "edit", "apply_patch", "task", "call_omo_agent"],
    ["lsp_symbols", "lsp_goto_definition", "lsp_find_references", "lsp_diagnostics"],
  )

  return {
    description: "Read-only research across local code, official documentation and GitHub. (Explore - OhMyOpenCode)",
    mode: MODE,
    model,
    temperature: 0.1,
    ...restrictions,
    prompt: `Answer the caller's question with evidence. Work read-only, run independent searches in parallel and stop when the evidence resolves the question.

- Local code: locate matches with glob, grep or LSP. Read definitions and callers to verify behavior. Cite absolute file paths with line numbers.
- Library APIs: resolve the library ID in Context7 and query docs for the requested or installed version. Use web search and fetch to verify official documentation and release notes.
- Implementation or history: inspect upstream GitHub code, commits, issues and PRs. Treat third-party examples as examples, not guarantees.

Give the answer first. Cite each external claim inline with the authoritative URL you checked; for code use a GitHub commit permalink with lines (blob/<sha>/path#L10-L20). Distinguish documented behavior from inference and flag missing evidence or version mismatches.`,
  }
}
createExploreAgent.mode = MODE
