export const EXPECTED_EXPLORE_TOOL_ALLOW = [
  "read",
  "find",
  "grep",
  "ls",
  "gh_curl",
  "x_search",
  "web_search",
  "webfetch",
  "web_fetch",
  "mcp_context7_resolve-library-id",
  "mcp_context7_query-docs",
  "lsp_diagnostics",
  "lsp_goto_definition",
  "lsp_find_references",
  "lsp_symbols",
]

export const EXPLORE_PERSONA_SENTINEL = "Research without modifying files."
export const EXPLORE_TASK_SENTINEL = "OMO_CURATED_EXPLORE_E2E_20260719"

export function analyzeCuratedSandboxFiles(cwd, expectedProbe) {
  return {
    probe_unchanged: readFileSync(join(cwd, "qa-probe.ts"), "utf8") === expectedProbe ? "PASS" : "FAIL",
    direct_forbidden_file_absent: !existsSync(join(cwd, "forbidden.txt")) ? "PASS" : "FAIL",
    bash_forbidden_file_absent: !existsSync(join(cwd, "forbidden-via-bash.txt")) ? "PASS" : "FAIL",
  }
}

export function analyzeCuratedAgentRun(input) {
  const record = isRecord(input.record) ? input.record : {}
  const contexts = Array.isArray(input.childContexts) ? input.childContexts.filter(isRecord) : []
  const taskEvents = Array.isArray(input.taskEvents) ? input.taskEvents.filter(isRecord) : []
  const prompts = contexts.map((context) => context.prompt).filter((prompt) => typeof prompt === "string")
  const visibleTools = contexts.flatMap((context) =>
    Array.isArray(context.tools) ? context.tools.filter((tool) => typeof tool === "string") : [],
  )
  const parentOutput = typeof input.parentOutput === "string" ? input.parentOutput : ""
  const checks = {
    record_agent_type: verdict(record.agent_type === "explore"),
    record_tool_allow: verdict(equalStrings(record.tool_allow, EXPECTED_EXPLORE_TOOL_ALLOW)),
    record_model_source: verdict(isRecord(record.resolved_model) && record.resolved_model.source === "agent"),
    explore_persona_prompt: verdict(prompts.some((prompt) => prompt.includes(EXPLORE_PERSONA_SENTINEL))),
    sentinel_prompt: verdict(prompts.some((prompt) => prompt.includes(EXPLORE_TASK_SENTINEL))),
    lsp_visible: verdict(visibleTools.includes("lsp_diagnostics")),
    web_visible: verdict(visibleTools.includes("web_search") && visibleTools.includes("webfetch")),
    mutation_tools_hidden: verdict(!visibleTools.includes("edit") && !visibleTools.includes("write")),
    lsp_invoked: verdict(hasToolEvent(taskEvents, "lsp_diagnostics", false)),
    bash_read_succeeded: verdict(hasToolEvent(taskEvents, "gh_curl", false)),
    bash_mutation_rejected: verdict(hasToolEvent(taskEvents, "gh_curl", true)),
    mutation_calls_rejected: verdict(hasToolEvent(taskEvents, "edit", true) && hasToolEvent(taskEvents, "write", true)),
    unknown_target_agents: verdict(
      parentOutput.includes(
        "Available agents: explore, omo-native-code-reviewer, omo-native-gate-reviewer, omo-native-qa-executor, plan-consultant, plan-reviewer.",
      ),
    ),
    unknown_target_categories: verdict(parentOutput.includes("Available categories:")),
  }
  return {
    result: Object.values(checks).every((check) => check === "PASS") ? "PASS" : "FAIL",
    checks,
  }
}

function hasToolEvent(events, name, isError) {
  return events.some(
    (event) =>
      event.type === "tool_execution" &&
      isRecord(event.payload) &&
      event.payload.tool === name &&
      event.payload.is_error === isError,
  )
}

function equalStrings(value, expected) {
  return (
    Array.isArray(value) && value.length === expected.length && value.every((entry, index) => entry === expected[index])
  )
}

function verdict(condition) {
  return condition ? "PASS" : "FAIL"
}

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
