export const OMO_CONFIG = {
  categories: {
    "unspecified-high": {
      description: "Local mock unspecified-high category for TUI QA.",
      model: "omo-mock/mock-1",
      reasoningEffort: "xhigh",
    },
  },
}

export const SCENARIOS = {
  full: {
    prompt:
      "Use the omo task tools to spawn a background child, continue its resident session, read its output, and cancel it.",
    parentSteps: [
      {
        type: "tool_call",
        name: "task",
        arguments: {
          category: "unspecified-high",
          prompt:
            "Inspect the isolated Senpi task lifecycle, report the initial result clearly, and remain ready for a continuation that verifies resident-session revival.",
          run_in_background: true,
          name: "tui-child",
        },
      },
      { type: "text", text: "tui parent observed the initial child completion" },
      {
        type: "tool_call",
        name: "task_send",
        arguments: {
          to: "tui-child",
          message:
            "Continue in the same resident child session, verify that revival preserved the initial task context, and produce a concise second-stage report describing what changed after the follow-up instruction.",
        },
      },
      { type: "text", text: "tui parent observed the continuation completion" },
      { type: "tool_call", name: "task_output", arguments: { name: "tui-child", mode: "full" } },
      {
        type: "tool_call",
        name: "task_cancel",
        arguments: { name: "tui-child", reason: "TUI QA cleanup after the complete transcript was captured" },
      },
      { type: "text", text: "tui full scenario complete" },
    ],
    childSteps: [
      { type: "text", text: "Initial child report: the isolated task lifecycle completed its first meaningful unit." },
      {
        type: "text",
        text: "Continuation child report: the resident session revived with its prior context and completed the follow-up unit.",
      },
    ],
  },
  edge: {
    prompt: "Exercise the task-family renderer edge path at 72 columns, then remain interactive.",
    parentSteps: [
      {
        type: "tool_call",
        name: "task",
        arguments: {
          category: "missing-cat",
          prompt:
            "한국어로 긴 작업 지시를 작성하고 여러 줄의 혼합 폭 텍스트가 72열 터미널에서 안전하게 줄임표 처리되는지 확인하세요.\nThen inspect the missing-category routing error and summarize the English continuation without overflowing the interactive xterm row.",
          name: "edge-missing-child",
        },
      },
      { type: "tool_call", name: "task_send", arguments: { to: "edge-missing-child", message: " \n\t " } },
      {
        type: "tool_call",
        name: "task_send",
        arguments: { to: "edge-missing-child", message: "edge missing child steer probe" },
      },
      {
        type: "tool_call",
        name: "task_send",
        arguments: {
          team_run_id: "edge-team-72",
          to: "edge-member",
          message: {
            type: "shutdown_request",
            reason: "Renderer QA request after the mixed Korean and English edge pass",
          },
        },
      },
      {
        type: "tool_call",
        name: "task_send",
        arguments: {
          team_run_id: "edge-team-72",
          to: "edge-member",
          message: {
            type: "shutdown_response",
            request_id: "edge-request-72",
            approve: false,
            reason: "Keep the member active until the compact renderer rows are verified",
          },
        },
      },
      { type: "tool_call", name: "task_output", arguments: { name: "edge-missing-child", mode: "status" } },
      { type: "tool_call", name: "task_cancel", arguments: { name: "edge-missing-child", reason: " \n\t " } },
      { type: "text", text: "tui edge scenario complete" },
    ],
    childSteps: [{ type: "text", text: "edge child should not run" }],
  },
  active: {
    prompt:
      "Spawn one active background task, then stop so the task footer and widget can be captured while the child is still running.",
    parentSteps: [
      {
        type: "tool_call",
        name: "task",
        arguments: {
          category: "unspecified-high",
          prompt:
            "Run a long built-in bash command for active-task TUI visual proof, then wait for completion without summarizing early.",
          run_in_background: true,
          name: "active-child",
        },
      },
      { type: "text", text: "active scenario parent stopped while active-child continues" },
    ],
    // A fast cold request completes first, then the hot request parks in the long tool call. The
    // visible live row must therefore show the latest request's 81% rate, not the 51% run aggregate.
    childSteps: [
      {
        type: "tool_call",
        name: "eval",
        arguments: { language: "js", summary: "print working directory", code: "return process.cwd()" },
        usage: { input: 4_000, output: 80, cacheRead: 0, cacheWrite: 1_000, totalTokens: 5_080, cost: 0.006 },
      },
      {
        type: "tool_call",
        name: "eval",
        arguments: {
          language: "js",
          summary: "hold active child for visual capture",
          code: 'await new Promise((resolve) => setTimeout(resolve, 30_000)); return "done"',
        },
        usage: { input: 1_200, output: 240, cacheRead: 6_800, cacheWrite: 400, totalTokens: 8_640, cost: 0.0421 },
      },
    ],
  },
  // Separate from `team`, which only renders a custom peer-message envelope and spawns no member.
  // This one creates a REAL team whose process-mode member parks in a long eval tool call, so the
  // live widget row for an RPC-backed member can be captured with non-zero cost/cache stats.
  "team-active": {
    prompt:
      "Create a team with one member that starts long-running work, then stop so the active member row can be captured while it is still running.",
    parentSteps: [
      {
        type: "tool_call",
        name: "team_create",
        arguments: {
          inline_spec: {
            name: "tui-active-team",
            members: [
              {
                name: "active-member",
                kind: "category",
                category: "unspecified-high",
                prompt:
                  "You are team member 'active-member'. Run the long eval step for active-member TUI visual proof and stay in it; do not summarize early.",
              },
            ],
          },
        },
      },
      { type: "text", text: "team-active scenario lead stopped while active-member continues" },
    ],
    childSteps: [
      {
        type: "tool_call",
        name: "eval",
        arguments: { language: "js", summary: "print working directory", code: "return process.cwd()" },
        usage: { input: 3_000, output: 60, cacheRead: 0, cacheWrite: 1_000, totalTokens: 4_060, cost: 0.004 },
      },
      {
        type: "tool_call",
        name: "eval",
        arguments: {
          language: "js",
          summary: "hold active team member for visual capture",
          code: 'await new Promise((resolve) => setTimeout(resolve, 30_000)); return "done"',
        },
        usage: {
          input: 900,
          output: 180,
          cacheRead: 5_100,
          cacheWrite: 0,
          totalTokens: 6_180,
          cost: { input: 0.004, output: 0.013, total: 0.017 },
        },
      },
    ],
  },
  team: {
    prompt: "Render one structured team message, then remain interactive for visual inspection.",
    customMessages: [
      {
        customType: "senpi-task.team-message",
        content:
          '<peer_message from="member-alpha" timestamp="100" messageId="team-visual-1" kind="message" correlationId="" summary="검토 완료">\n한국어 팀 메시지 본문과 the actual review result are visible without protocol tags.\n</peer_message>',
        details: {
          from: "member-alpha",
          messageId: "team-visual-1",
          summary: "검토 완료",
          body: "한국어 팀 메시지 본문과 the actual review result are visible without protocol tags.",
        },
      },
    ],
    parentSteps: [{ type: "text", text: "team message renderer scenario complete" }],
    childSteps: [{ type: "text", text: "team scenario has no child" }],
  },
}

export function scenarioUsage() {
  return Object.keys(SCENARIOS).sort().join("|")
}
