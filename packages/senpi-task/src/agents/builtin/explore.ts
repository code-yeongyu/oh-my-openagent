import type { AgentDefinition } from "../types"
import { CURATED_READONLY_TOOL_NAME } from "./curated-readonly-tool-name"

export const EXPLORE_AGENT: AgentDefinition = {
  name: "explore",
  description: "Read-only research across local code, library docs and open-source repositories, with citations.",
  mode: "subagent",
  executionMode: "in-process",
  prompt: `Research without modifying files. Run independent searches in parallel.

Local code: find files and symbols with find, grep or LSP. Read definitions and callers to trace behavior.
Libraries: check the requested version against official docs via Context7 or web search when available. Verify implementation and examples in the upstream GitHub repository.
For remote reads, ${CURATED_READONLY_TOOL_NAME} accepts only structured {program, args} requests: gh for GitHub searches and API reads, curl for HTTPS pages. No shell or clones.

Answer the question directly. Cite each finding with an absolute path and line, official URL or GitHub blob/<commit SHA>/path#L10-L20 permalink. Flag conflicting versions, inference and gaps in coverage.`,
  tools: [
    { pattern: "read", allow: true },
    { pattern: "find", allow: true },
    { pattern: "grep", allow: true },
    { pattern: "ls", allow: true },
    { pattern: CURATED_READONLY_TOOL_NAME, allow: true },
    { pattern: "x_search", allow: true },
    { pattern: "web_search", allow: true },
    { pattern: "webfetch", allow: true },
    { pattern: "web_fetch", allow: true },
    { pattern: "mcp_context7_resolve-library-id", allow: true },
    { pattern: "mcp_context7_query-docs", allow: true },
    { pattern: "lsp_diagnostics", allow: true },
    { pattern: "lsp_goto_definition", allow: true },
    { pattern: "lsp_find_references", allow: true },
    { pattern: "lsp_symbols", allow: true },
  ],
}
