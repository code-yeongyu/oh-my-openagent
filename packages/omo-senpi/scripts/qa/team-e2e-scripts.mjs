#!/usr/bin/env node
import { holdUntilFile } from "./resume-e2e-runtime.mjs"
import { runtimeRootDir } from "./team-e2e-support.mjs"

const QUICK_PROMPT =
  "You are team member 'quick'. MOCKROLE=quick. Report to the lead when injected work arrives, then end your turn."
const FIXTURE_PROMPT = "You are team member 'fixture'. MOCKROLE=fixture. Acknowledge, then finish."
const DURA_PROMPT = "You are team member 'dura'. MOCKROLE=dura. Seed your backlog, then end your turn."
const RCL_PROMPT = "You are team member 'rcl'. MOCKROLE=quick. Acknowledge, then finish."

function toolCall(name, args) {
  return { type: "tool_call", name, arguments: args }
}

function text(value) {
  return { type: "text", text: value }
}

// Holds the lead's turn in an eval cell until the lead poller has picked up quick's reply (so
// returning crosses a tool boundary and delivers the queued steer without tripping loop-guard).
function holdUntilLeadInboxActive(sandbox) {
  const runtimeRoot = runtimeRootDir(sandbox)
  const summary = "wait for lead inbox reply from quick"
  const code = [
    'const fs = await import("node:fs"), path = await import("node:path")',
    `const root = ${JSON.stringify(runtimeRoot)}`,
    "const until = Date.now() + 45_000",
    "const hasActivity = () => {",
    "  if (!fs.existsSync(root)) return false",
    "  for (const runId of fs.readdirSync(root)) {",
    '    const inbox = path.join(root, runId, "inboxes", "lead")',
    "    if (!fs.existsSync(inbox)) continue",
    '    if (fs.readdirSync(inbox).some((name) => name.startsWith(".delivering-") && name.endsWith(".json"))) return true',
    '    const processed = path.join(inbox, "processed")',
    '    if (fs.existsSync(processed) && fs.readdirSync(processed).some((name) => name.endsWith(".json"))) return true',
    "  }",
    "  return false",
    "}",
    "while (!hasActivity()) {",
    `  if (Date.now() > until) throw new Error(${JSON.stringify(`timed out: ${summary}`)})`,
    "  await new Promise((resolve) => setTimeout(resolve, 50))",
    "}",
    'return "lead-inbox-active"',
  ].join("\n")
  return toolCall("eval", { language: "js", summary, code })
}

function holdUntilLeadInboxDrained(sandbox) {
  const runtimeRoot = runtimeRootDir(sandbox)
  const summary = "wait for lead inbox reservation to commit to processed"
  const code = [
    'const fs = await import("node:fs"), path = await import("node:path")',
    `const root = ${JSON.stringify(runtimeRoot)}`,
    "const until = Date.now() + 45_000",
    "const isDrained = () => {",
    "  if (!fs.existsSync(root)) return false",
    "  for (const runId of fs.readdirSync(root)) {",
    '    const inbox = path.join(root, runId, "inboxes", "lead")',
    "    if (!fs.existsSync(inbox)) continue",
    '    const pending = fs.readdirSync(inbox).some((name) => name.endsWith(".json"))',
    '    const processed = path.join(inbox, "processed")',
    '    const done = fs.existsSync(processed) && fs.readdirSync(processed).some((name) => name.endsWith(".json"))',
    "    if (!pending && done) return true",
    "  }",
    "  return false",
    "}",
    "while (!isDrained()) {",
    `  if (Date.now() > until) throw new Error(${JSON.stringify(`timed out: ${summary}`)})`,
    "  await new Promise((resolve) => setTimeout(resolve, 50))",
    "}",
    'return "lead-inbox-drained"',
  ].join("\n")
  return toolCall("eval", { language: "js", summary, code })
}

export function leadScript(sandbox) {
  return {
    lead: [
      toolCall("team_create", {
        team_name: "stale-named-team",
        inline_spec: {
          name: "e2eteam",
          members: [
            { name: "quick", kind: "category", category: "quick", prompt: QUICK_PROMPT },
            { name: "fixture", kind: "subagent_type", subagent_type: "fixture", prompt: FIXTURE_PROMPT },
          ],
        },
      }),
      toolCall("task_send", {
        team_run_id: "__TEAM_RUN_ID__",
        to: "quick",
        message: "LEAD2QUICK injected handshake: report QUICK2LEAD after this arrives",
      }),
      holdUntilLeadInboxActive(sandbox),
      // Cross one extra tool boundary in case the poller reserved the file just before queuing the
      // steer, then hold until the poller commits the reservation to processed/.
      toolCall("eval", { language: "js", summary: "cross steer boundary", code: 'return "steer-boundary"' }),
      holdUntilLeadInboxDrained(sandbox),
      { type: "hang" },
    ],
    quick: [
      text("quick initial turn ended; waiting for an injected lead message"),
      toolCall("task_send", { to: "lead", message: "QUICK2LEAD member report delivered by injection" }),
      { type: "hang" },
    ],
    fixture: [text("fixture member acknowledged")],
  }
}

export const DURA_REVIVE_SCRIPT = {
  lead: [
    toolCall("team_create", {
      inline_spec: {
        name: "durateam",
        members: [{ name: "dura", kind: "category", category: "dura", prompt: DURA_PROMPT }],
      },
    }),
    toolCall("task_send", { team_run_id: "__TEAM_RUN_ID__", to: "dura", message: "DURA-DRAIN durability payload one" }),
    toolCall("task_send", { team_run_id: "__TEAM_RUN_ID__", to: "dura", message: "DURA-DRAIN durability payload two" }),
    { type: "hang" },
  ],
  dura: [text("dura member seeded and initial turn ended")],
}

export const DURA_SEED_SCRIPT = {
  lead: [
    toolCall("team_create", {
      inline_spec: {
        name: "rclteam",
        members: [{ name: "rcl", kind: "category", category: "quick", prompt: RCL_PROMPT }],
      },
    }),
    text("reclaim seed team is active"),
  ],
  quick: [text("rcl member acknowledged")],
}

export const NOOP_SCRIPT = {
  lead: [text("fresh boot for session_start reclaim")],
}

export const CRASH_RESTART_SCRIPT = {
  lead: [{ type: "wait_for_liveness" }],
}

// Print mode exits the moment its scripted turns settle, while the member mailbox poller only ticks
// on 1s intervals and the ack scanner commits only after the injected envelope reaches the session
// JSONL at a tool boundary. Two eval-held waits keep the turn (and therefore the process) alive
// across exactly those boundaries: reservation first, durable processed commit second.
export function crashReplacementScript(unreadPath, processedPath) {
  return {
    quick: [
      holdUntilPath(unreadPath, "absent"),
      holdUntilPath(processedPath, "present"),
      text("replacement crash message recovered"),
    ],
  }
}

function holdUntilPath(path, mode) {
  const hit = mode === "present" ? "fs.existsSync(target)" : "!fs.existsSync(target)"
  const summary = `wait for ${path} to be ${mode}`
  const code = [
    'const fs = await import("node:fs")',
    `const target = ${JSON.stringify(path)}`,
    "const until = Date.now() + 25_000",
    `while (!(${hit})) {`,
    `  if (Date.now() > until) throw new Error(${JSON.stringify(`timed out: ${summary}`)})`,
    "  await new Promise((resolve) => setTimeout(resolve, 50))",
    "}",
    'return "released"',
  ].join("\n")
  return toolCall("eval", { language: "js", summary, code })
}

export function crashSeedScript(sentinel) {
  return {
    lead: [
      toolCall("team_create", {
        inline_spec: {
          name: "crashteam",
          members: [
            {
              name: "crash",
              kind: "category",
              category: "quick",
              prompt:
                "You are team member 'crash'. MOCKROLE=quick. End your turn, then accept one crash-window injection.",
            },
          ],
        },
      }),
      toolCall("task_send", { team_run_id: "__TEAM_RUN_ID__", to: "crash", message: "CRASH-ONCE inject exactly once" }),
      holdUntilFile(sentinel),
      text("crash seed lead settled"),
    ],
    quick: [text("crash member ready and idle"), { type: "hang" }],
  }
}
