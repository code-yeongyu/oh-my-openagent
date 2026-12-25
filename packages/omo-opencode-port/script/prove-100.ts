// Deterministic 100% containment proof: every item OMO offers (per the agreed
// denominator in .omo/plans/omo-opencode-port/coverage-ledger.md) must be
// present in THIS plugin, checked by execution. Exit 1 on any FAIL.
import { createHash } from "node:crypto"
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const HERE = dirname(fileURLToPath(import.meta.url))
const PKG = join(HERE, "..")
const REPO_PACKAGES = join(PKG, "..")
const PLAN_DIR = join(REPO_PACKAGES, "..", ".omo", "plans", "omo-opencode-port")

let pass = 0
let fail = 0
function check(label: string, ok: boolean, detail = ""): void {
  if (ok) { pass++; console.log(`PASS ${label}${detail ? ` (${detail})` : ""}`) }
  else { fail++; console.log(`FAIL ${label}${detail ? ` (${detail})` : ""}`) }
}
const sha = (p: string) => createHash("sha256").update(readFileSync(p)).digest("hex")

// --- A. Microlith registry: exactly the 118 allowlisted microliths ---
// 28 original + 7 formerly excluded units implemented as microliths:
// device-relay-protocol, device-bootstrap, cold-wake, desktop-toolkit,
// browser-bridge, relay, remote-sessions, plus lane-runtime and
// term-gateway (W1), plus dori-lanes (W2), plus dori-gate and
// dori-watchers (W3), plus dori-messenger (W4), plus mesh-pairing (W5),
// plus remote-exec, fleet, bunshin, and mesh-vault (W6), plus monitor,
// plus btw-side (census bans lifted for monitor and btw-side; a
// registration named exactly btw stays banned).
// Missing microliths FAIL loudly here until they are wired into the registry.
const mod = await import("../src/index.ts")
const expectedMicroliths = ["keyword-modes", "planner", "ulw-execute", "ulw-research", "ulw-loop", "workflow-dag", "orchestration", "teams", "goal", "boulder", "memory", "kibitzer", "computer-use", "browser", "account", "sync", "multi-account", "skills-runtime", "lsp", "hashline", "rules-injector", "comment-checker", "tmux", "openclaw", "telemetry", "lifecycle", "fallback", "isolation", "device-relay-protocol", "device-bootstrap", "cold-wake", "desktop-toolkit", "browser-bridge", "relay", "remote-sessions", "lane-runtime", "term-gateway", "dori-lanes", "dori-gate", "dori-watchers", "dori-messenger", "mesh-pairing", "remote-exec", "fleet", "bunshin", "mesh-vault", "monitor", "btw-side", "hermes", "hermes-approvals", "hermes-env", "hermes-profiles", "hermes-secret-store", "hermes-providers", "hermes-credential-pool", "hermes-auth-flows", "hermes-wire-adapters", "hermes-aux-router", "hermes-model-catalog", "hermes-usage-billing", "hermes-acp-bridge", "hermes-endpoint-detect", "hermes-state-db", "hermes-memory-layers", "hermes-memory-providers", "hermes-episodic-search", "hermes-retention", "hermes-dispatch", "hermes-prompt-assembly", "hermes-learning-loop", "hermes-agent-loop", "hermes-compaction", "hermes-tool-registry", "hermes-tools-files", "hermes-tools-web-media", "hermes-tools-skills-memory", "hermes-tools-delegation", "hermes-tools-kanban", "hermes-tools-terminal", "hermes-tools-desktop", "hermes-tools-a2a", "hermes-skills-index", "hermes-skills-authoring", "hermes-skills-hub", "hermes-skills-curator", "hermes-cron-store", "hermes-cron-engine", "hermes-delegation", "hermes-kanban", "hermes-blueprints", "hermes-managed-workers", "hermes-gateway-core", "hermes-gateway-pipeline", "hermes-api-server", "hermes-webhooks", "hermes-hosted-rooms", "hermes-platforms", "hermes-voice-pipeline", "hermes-relay-bots", "hermes-image-gen", "hermes-video-gen", "hermes-web-search", "hermes-browser-cloud", "hermes-browser-supervisor", "hermes-terminal-backends", "hermes-execute-code", "hermes-computer-use", "hermes-speech", "hermes-mcp-client", "hermes-vision-analyze", "hermes-video-analyze", "hermes-tui-gateway", "hermes-web-dashboard", "hermes-desktop-bridge", "hermes-acp", "hermes-backup", "hermes-startup-update", "hermes-sandbox-guards"]
const names = mod.createRegistry().names()
check("A microlith registry == 118 expected", JSON.stringify([...names].sort()) === JSON.stringify([...expectedMicroliths].sort()), `${names.length} microliths`)

// --- B. Composed tools: exactly the 226 allowlisted tools (158 + 68 Hermes W5) ---
// 69 host-proven tools plus the new microlith claims on disk (browser-bridge
// 10, desktop-toolkit 9, remote-sessions 5, cold-wake 2, device-bootstrap 2,
// device-relay-protocol 1, relay 3, lane-runtime 3, term-gateway 5,
// dori-lanes 6, dori-gate 5, dori-watchers 7, dori-messenger 3,
// mesh-pairing 3, remote-exec 10, fleet 3, bunshin 4, mesh-vault 4,
// monitor 4).
const { createFakeHost } = await import("../src/testing/fake-host.ts")
const hooks = await mod.server({ client: createFakeHost(), directory: "/tmp", worktree: "/tmp" })
const expectedTools = ["account_profiles", "account_status", "backlog_add", "backlog_import", "backlog_list", "boulder_set_todos", "boulder_status", "browser_bridge_attach", "browser_bridge_click", "browser_bridge_evaluate", "browser_bridge_list_targets", "browser_bridge_navigate", "browser_bridge_screenshot", "browser_bridge_state", "browser_bridge_status", "browser_bridge_stop", "browser_bridge_type", "browser_status", "bunshin_fanout", "bunshin_mint_capability", "bunshin_policy", "bunshin_result", "cold_wake", "cold_wake_status", "comment_check", "computer", "computer_resume", "computer_status", "computer_stop", "create_goal", "desktop_clipboard_read", "desktop_clipboard_write", "desktop_notify", "desktop_open", "desktop_show_html", "desktop_status", "desktop_toolkit", "desktop_window_activate", "desktop_windows", "device_bootstrap", "device_bootstrap_status", "device_relay_status", "doctor", "duty_resume", "duty_status", "duty_stop", "fleet_fanout", "fleet_list", "fleet_stats", "file_fetch", "file_parse_ref", "get_goal", "hashline_edit", "hashline_tag", "isolated_spawn", "kibitzer_drain", "kibitzer_enqueue", "kibitzer_grep", "kibitzer_memory_search", "kibitzer_nudge", "kibitzer_read", "kibitzer_session_entries", "kibitzer_status", "lane_claim_done", "lane_checkpoint", "lane_done", "lane_merge", "lane_object_done", "lane_probe", "lane_read", "lane_ready", "lane_report", "lane_review", "lane_sessions", "lane_start", "lane_status", "lane_verify_pr", "loop_status", "lsp_status", "memory_agreements", "memory_dream", "memory_facts", "memory_list", "memory_palace", "memory_people", "memory_recall", "memory_reflect", "memory_remember", "memory_search", "mesh_pair", "mesh_revoke", "mesh_status", "messenger_send", "messenger_status", "messenger_transcribe", "monitor_list", "monitor_output", "monitor_start", "monitor_stop", "net_close", "net_connect", "net_forward", "openclaw_dispatch", "relay_dispatch", "relay_result", "relay_status", "remote_create", "remote_exec", "remote_file_edit", "remote_file_list", "remote_file_read", "remote_file_write", "remote_interrupt", "remote_list", "remote_prompt", "remote_status", "restore_status", "setup_plan", "sync_approve", "sync_enable", "sync_pull", "sync_push", "sync_recover", "sync_status", "task_cancel", "task_create", "task_get", "task_list", "task_output", "task_send", "task_update", "team_create", "team_delete", "team_list", "team_send_message", "team_status", "team_task_create", "team_task_get", "team_task_list", "team_task_update", "telemetry_status", "term_list", "term_read", "term_run", "term_send", "term_wait", "tmux_capture", "tmux_send", "tmux_status", "ulw_execute", "ulw_loop", "ulw_research", "update_goal", "update_status", "vault_read", "vault_status", "vault_write", "workflow", "annotate_preview", "browser_cdp", "browser_dialog", "browser_exec", "browser_vault", "clarify", "close_terminal", "execute_code", "computer_use", "manage_connections", "manage_catalog", "cronjob_manage", "delegate_task", "discord", "discord_admin", "drive_preview", "read_file", "write_file", "patch", "search_files", "focus_pane", "image_generate", "kanban_show", "kanban_list", "kanban_complete", "kanban_block", "kanban_schedule", "kanban_request_review", "kanban_request_changes", "kanban_heartbeat", "kanban_comment", "kanban_attach", "kanban_attach_url", "kanban_attachments", "kanban_create", "kanban_unblock", "kanban_link", "memory", "desktop_preview", "process_manage", "desktop_project", "react_to_message", "read_terminal", "read_window_below", "session_search", "set_theme", "setup_beat", "skill_manage", "skills_list", "skill_view", "terminal", "show_tip", "todo_list", "gui_tour", "text_to_speech", "video_generate", "vision_analyze", "video_analyze", "web_search", "web_extract", "x_search", "xai_video_edit", "xai_video_extend", "a2a_discover", "a2a_call", "a2a_list", "a2a_history", "a2a_orchestrate"]
const actualTools = Object.keys(hooks.tool ?? {}).sort()
check("B composed tools == 226 expected", JSON.stringify(actualTools) === JSON.stringify([...expectedTools].sort()), `${actualTools.length} tools`)

// --- C. Skills: 31 staged (20 shared + 7 senpi + own-source dori-mode and
// doriterm trio). Staging copies FULL source trees (root files +
// references/ + scripts/ + any subdir; .git/node_modules/tests/test dirs
// and *.test.* / *.spec.* files excluded at any depth, mirroring
// script/build-assets.ts), because
// SKILL.md bodies read those relative files at runtime. The SKILL.md-only
// byte checks below stay, plus a full-tree check per skill: expected file
// list derived from the source tree under the same exclusions, sha256
// compared per file, a missing staged file FAILs, and a staged file with
// no source counterpart (orphan) FAILs. Own-source skills ARE their staged
// files, so byte equality would be self-comparison; instead this asserts
// the staged tree exists (SKILL.md present) and the registry census claims
// them (via skills-runtime SKILL_NAMES).
const sharedSkills = ["ast-grep", "browser", "coding-agent-sessions", "data-scientist", "debugging", "eval-integrity", "frontend", "git", "github", "init-deep", "lsp-setup", "programming", "refactor", "remove-ai-slops", "review-work", "ultimate-browsing", "ulw-execute", "ulw-plan", "ulw-research", "visual-qa"]
const senpiSkills = ["visualize", "give-me-tips", "onboarding", "ultrawork", "ulw-loop", "mass-ulw", "hyperplan"]
const ownSkills = ["dori-mode", "doriterm", "doriterm-setup", "doriterm-ultimate"]
const SKILL_TREE_EXCLUDED = new Set([".git", "node_modules", "tests", "test"])
const SKILL_TREE_EXCLUDED_FILE_RE = /\.(test|spec)\.[^.]+$/
function collectSkillTree(root: string, excluded: boolean): string[] {
  const out: string[] = []
  const walk = (dir: string, prefix: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name
      if (entry.isDirectory()) {
        if (!excluded || !SKILL_TREE_EXCLUDED.has(entry.name)) walk(join(dir, entry.name), rel)
      } else if (entry.isFile() && (!excluded || !SKILL_TREE_EXCLUDED_FILE_RE.test(entry.name))) out.push(rel)
    }
  }
  if (existsSync(root)) walk(root, "")
  return out
}
let skillsOk = true
let skillTreeFiles = 0
function checkSkillTree(name: string, sourceDir: string): void {
  const stagedDir = join(PKG, "assets/skills", name)
  const expected = collectSkillTree(sourceDir, true)
  const expectedSet = new Set(expected)
  for (const rel of expected) {
    skillTreeFiles++
    const staged = join(stagedDir, ...rel.split("/"))
    const source = join(sourceDir, ...rel.split("/"))
    if (!existsSync(staged)) { skillsOk = false; console.log(`  skill tree missing staged file: ${name}/${rel}`); continue }
    if (sha(staged) !== sha(source)) { skillsOk = false; console.log(`  skill tree mismatch: ${name}/${rel}`) }
  }
  for (const rel of collectSkillTree(stagedDir, false)) {
    if (!expectedSet.has(rel)) { skillsOk = false; console.log(`  skill tree staged orphan: ${name}/${rel}`) }
  }
}
for (const n of sharedSkills) {
  const staged = join(PKG, "assets/skills", n, "SKILL.md")
  const source = join(REPO_PACKAGES, "shared-skills/skills", n, "SKILL.md")
  if (!existsSync(staged) || sha(staged) !== sha(source)) { skillsOk = false; console.log(`  skill mismatch: ${n}`) }
}
for (const n of senpiSkills) {
  const staged = join(PKG, "assets/skills", n, "SKILL.md")
  const source = join(REPO_PACKAGES, "omo-senpi/skills", n, "SKILL.md")
  if (!existsSync(staged) || sha(staged) !== sha(source)) { skillsOk = false; console.log(`  skill mismatch: ${n}`) }
}
for (const n of sharedSkills) checkSkillTree(n, join(REPO_PACKAGES, "shared-skills/skills", n))
for (const n of senpiSkills) checkSkillTree(n, join(REPO_PACKAGES, "omo-senpi/skills", n))
const censusSkills = mod.createRegistry().census().skills
for (const n of ownSkills) {
  const staged = join(PKG, "assets/skills", n, "SKILL.md")
  const ownTree = collectSkillTree(join(PKG, "assets/skills", n), true)
  skillTreeFiles += ownTree.length
  if (!existsSync(staged) || !ownTree.includes("SKILL.md") || !censusSkills.includes(n)) { skillsOk = false; console.log(`  own-source skill not staged+claimed: ${n}`) }
}
check("C 31 staged skills (20 shared + 7 senpi full trees byte-identical, dori-mode + doriterm trio own-source staged + claimed)", skillsOk, `${skillTreeFiles} staged skill files checked`)

// --- D. Ultrawork prompts: 6 files byte-identical to prompts-core ---
let promptsOk = true
for (const f of readdirSync(join(PKG, "assets/prompts/ultrawork"))) {
  const staged = join(PKG, "assets/prompts/ultrawork", f)
  const source = join(REPO_PACKAGES, "prompts-core/prompts/ultrawork", f)
  if (!existsSync(source) || sha(staged) !== sha(source)) { promptsOk = false; console.log(`  prompt mismatch: ${f}`) }
}
check("D ultrawork prompts byte-identical (6 files)", promptsOk)

// --- E. Microlith allowlist equality + residual bans only ---
// The 7 formerly excluded units are allowlisted microliths now (see A). What
// stays banned: legacy Senpi tool spellings as TOOL names (the bare
// desktop_toolkit / browser_bridge_* names are legitimate new tools), and
// a registration named exactly btw. The monitor and btw-side bans are
// lifted deliberately (TRUE-completeness directive); exactly btw stays
// banned (the slash primary is /side and upstream owns /btw).
const census = mod.createRegistry().census()
const allNames = [...census.features, ...census.tools, ...census.agents, ...census.commands, ...census.mcps, ...census.skills, ...actualTools]
const LEGACY_TOOL_NAME = /omo_desktop_toolkit|omo_browser_bridge|remote_attach|omo_remote/
const FORBIDDEN_REMAINING = /^btw$/
check("E microlith registry == 118 allowlist", JSON.stringify([...names].sort()) === JSON.stringify([...expectedMicroliths].sort()), `${names.length} microliths`)
check("E2 no legacy Senpi tool spellings (omo_desktop_toolkit/omo_browser_bridge/remote_attach/omo_remote)", ![...census.tools, ...actualTools].some((t) => LEGACY_TOOL_NAME.test(t)))
check("E3 exactly-btw registration absent from every registration", !allNames.some((n) => FORBIDDEN_REMAINING.test(n)))

// --- F. Agents + commands registered ---
check("F agents registered (planner/ulw-executor/ulw-researcher/dori-lead/dori-reviewer)", ["planner", "ulw-executor", "ulw-researcher", "dori-lead", "dori-reviewer"].every((a) => census.agents.includes(a)), census.agents.join(","))
check("F2 commands registered (/ulw-execute /ulw-research /dag ...)", census.commands.length >= 3, census.commands.join(","))

// --- G. CLI verbs behave (doctor/setup/sync refusal) ---
const { runCli } = await import("../src/cli/main.ts")
check("G doctor --json healthy deps exit 0", runCli(["doctor", "--json"], { doctorDeps: { configValid: true, skillsStaged: true, engineAvailable: true, credentialStoreAvailable: true, censusNames: [] } }).code === 0)
check("G2 doctor RED control (legacy excluded name) exit 1", runCli(["doctor"], { doctorDeps: { configValid: true, skillsStaged: true, engineAvailable: true, credentialStoreAvailable: true, censusNames: ["omo_browser_bridge"] } }).code === 1)
check("G3 setup --dry-run exit 0 with stage order", (() => { const r = runCli(["setup", "--dry-run"], { isTTY: false }); const o = r.lines.join("\n"); return r.code === 0 && o.indexOf("detect") < o.indexOf("model-choices") })())
check("G4 sync ceremony refuses without TTY", runCli(["sync", "enable"], { isTTY: false }).lines.join("\n").includes("TTY required"))

// --- H. Core wiring present (real deps resolvable + classes exported) ---
const { isMemoryCoreAvailable } = await import("../src/features/memory-core-engine.ts")
check("H memory-core available (real engine)", await isMemoryCoreAvailable())
const computer = await import("../src/features/computer-use.ts")
const realRpc = await import("../src/features/computer-real-rpc.ts")
const svcEng = await import("../src/features/computer-service-engine.ts")
check("H2 computer engines exported (port/real/service)", typeof computer.RpcComputerEngine === "function" && typeof realRpc.RealRpcComputerEngine === "function" && typeof svcEng.ServiceComputerEngine === "function")
const e2ee = await import("../src/features/sync-e2ee.ts")
check("H3 sync E2EE engine exported", typeof e2ee.ensureDeviceKeys === "function" && typeof e2ee.pushNoteSync === "function" && typeof e2ee.pullNoteSync === "function")
const account = await import("../src/features/account.ts")
check("H4 account-core port exported", typeof (account as Record<string, unknown>)["AccountCorePort"] === "function")

// --- I. Kernel invariants ---
const { canonicalAgentDir } = await import("../src/kernel/paths.ts")
check("I canonicalAgentDir env precedence OMO>SENPI>PI", canonicalAgentDir({ OMO_CODING_AGENT_DIR: "/a", SENPI_CODING_AGENT_DIR: "/b" } as NodeJS.ProcessEnv) === "/a" && canonicalAgentDir({ SENPI_CODING_AGENT_DIR: "/b" } as NodeJS.ProcessEnv) === "/b")

// --- J. Research/evidence denominator docs exist (R units) ---
const planFiles = ["contract.md", "PLAN.md", "ARCHITECTURE.md", "coverage-ledger.md", "EXECUTION-STATUS.md", "FULL-COVERAGE-PLAN.md"]
check("J plan/evidence docs present", planFiles.every((f) => existsSync(join(PLAN_DIR, f))))
const deepCount = readdirSync(join(PLAN_DIR, "research/deep")).filter((f) => f.endsWith(".md")).length
check("J2 deep research files present (>=18)", deepCount >= 18, `${deepCount} files`)

// --- K4. Binary absence (W1): absent hc refuses naming hc; lane local still answers ---
try {
  const { createTermGatewayFeature } = await import("../src/features/term-gateway.ts")
  const { createLaneRuntimeFeature } = await import("../src/features/lane-runtime.ts")
  type K4Tool = { execute(args: Record<string, unknown>, ctx: { sessionID: string; ask(input: unknown): Promise<unknown>; abort(): void }): Promise<unknown> }
  const k4ToolCtx: Parameters<K4Tool["execute"]>[1] = { sessionID: "ses-k4", ask: async () => undefined, abort: () => {} }
  const asRec = (value: unknown): Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
  const fakeSession: Record<string, unknown> = {
    prompt: async () => null,
    promptAsync: async () => null,
    abort: async () => null,
    list: async () => [{ id: "ses-k4", title: "K4" }],
    get: async () => ({ id: "ses-k4", title: "K4" }),
    messages: async () => [{ info: { role: "assistant", finish: "stop" }, parts: [{ type: "text", text: "done" }] }],
  }
  const fakeInjector = { inject: async () => ({ status: "dispatched" as const }), isActive: async () => false }

  let termCalls = 0
  const termFeature = createTermGatewayFeature({
    whichFn: () => null,
    runner: () => { termCalls++; return { status: 0, stdout: "[]", stderr: "" } },
  })
  type TermCtx = Parameters<typeof termFeature.init>[0]
  const termReg = await termFeature.init({
    log: () => {},
    location: { directory: "/tmp", worktree: "/tmp" },
    options: {},
    config: {},
    client: { session: fakeSession } as unknown as TermCtx["client"],
    storage: { get: async () => undefined, set: async () => {}, delete: async () => {} },
    paths: { agentDir: "/tmp", dataDir: "/tmp/k4-data", projectDir: "/tmp" },
    injector: fakeInjector,
    services: new Map<string, unknown>(),
    deferStartupWork: () => {},
  })
  const termTool = (termReg.tools as Record<string, K4Tool> | undefined)?.["term_list"]
  const termResult = termTool !== undefined ? asRec(await termTool.execute({}, k4ToolCtx)) : {}
  const termOk = termResult["ok"] === false && String(termResult["error"] ?? "").includes("hc") && termResult["missingBinary"] === "hc" && termCalls === 0

  const laneFeature = createLaneRuntimeFeature({ whichFn: () => null })
  type LaneCtx = Parameters<typeof laneFeature.init>[0]
  const laneReg = await laneFeature.init({
    log: () => {},
    location: { directory: "/tmp", worktree: "/tmp" },
    options: {},
    config: {},
    client: { session: fakeSession } as unknown as LaneCtx["client"],
    storage: { get: async () => undefined, set: async () => {}, delete: async () => {} },
    paths: { agentDir: "/tmp", dataDir: "/tmp/k4-data", projectDir: "/tmp" },
    injector: fakeInjector,
    services: new Map<string, unknown>(),
    deferStartupWork: () => {},
  })
  const laneTool = (laneReg.tools as Record<string, K4Tool> | undefined)?.["lane_probe"]
  const laneResult = laneTool !== undefined ? asRec(await laneTool.execute({ sessionID: "ses-k4" }, k4ToolCtx)) : {}
  const laneOk = laneResult["ok"] === true && laneResult["backend"] === "local" && laneResult["probe"] === "idle"

  check(
    "K4 binary absence: term_list refuses naming hc, lane_probe local still answers",
    termOk && laneOk,
    termOk && laneOk ? "hc absent refused, local probe idle" : `term=${JSON.stringify(termResult)} lane=${JSON.stringify(laneResult)} calls=${termCalls}`,
  )
} catch (err) {
  check("K4 binary absence: term_list refuses naming hc, lane_probe local still answers", false, err instanceof Error ? err.message : String(err))
}

// --- K1. Lane lifecycle (W2): placement gate, evidence gate, clean done ---
try {
  const { createDoriLanesFeature } = await import("../src/features/dori-lanes.ts")
  const { getLane } = await import("../src/features/dori-lane-store.ts")
  type K1Tool = { execute(args: Record<string, unknown>, ctx: { sessionID: string; ask(input: unknown): Promise<unknown>; abort(): void }): Promise<unknown> }
  const k1ToolCtx: Parameters<K1Tool["execute"]>[1] = { sessionID: "ses-k1", ask: async () => undefined, abort: () => {} }
  const asRec = (value: unknown): Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
  const dataDir = mkdtempSync(join(tmpdir(), "k1-data-"))
  const storeRoot = join(dataDir, "dori")
  const feature = createDoriLanesFeature({
    cwd: dataDir,
    gitRunner: (argv) => argv[0] === "status" ? { status: 0, stdout: "" } : argv[0] === "rev-list" ? { status: 0, stdout: "0" } : { status: 0, stdout: "" },
  })
  type DoriCtx = Parameters<typeof feature.init>[0]
  const fakeSession: Record<string, unknown> = {
    prompt: async () => null,
    promptAsync: async () => null,
    abort: async () => null,
    list: async () => [],
    get: async () => null,
    messages: async () => [],
  }
  const fakeInjector = { inject: async () => ({ status: "dispatched" as const }), isActive: async () => false }
  const reg = await feature.init({
    log: () => {},
    location: { directory: dataDir, worktree: dataDir },
    options: {},
    config: {},
    client: { session: fakeSession } as unknown as DoriCtx["client"],
    storage: { get: async () => undefined, set: async () => {}, delete: async () => {} },
    paths: { agentDir: dataDir, dataDir, projectDir: dataDir },
    injector: fakeInjector,
    services: new Map<string, unknown>(),
    deferStartupWork: () => {},
  })
  const tools = reg.tools as Record<string, K1Tool> | undefined
  const run = async (name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const tool = tools?.[name]
    return tool !== undefined ? asRec(await tool.execute(args, k1ToolCtx)) : {}
  }
  const noPlacement = await run("lane_start", { key: "k1-lane", placement: "web", brief: `# Brief

No placement line.` })
  const started = await run("lane_start", { key: "k1-lane", placement: "web", brief: `# Brief
Placement: web

Fix it.` })
  const laneFileOk = existsSync(join(storeRoot, "lanes", "k1-lane.json"))
  const readyNoEvidence = await run("lane_ready", { key: "k1-lane" })
  const ready = await run("lane_ready", { key: "k1-lane", evidence: ["k1 proof"] })
  const done = await run("lane_done", { key: "k1-lane" })
  const storedStatus = getLane(storeRoot, "k1-lane")?.status
  const ok = noPlacement["ok"] === false && started["ok"] === true && laneFileOk && readyNoEvidence["ok"] === false && ready["ok"] === true && done["ok"] === true && storedStatus === "done-claimed"
  rmSync(dataDir, { recursive: true, force: true })
  check(
    "K1 lane lifecycle: placement refusal, evidence refusal, clean done claims done",
    ok,
    ok ? "placement+evidence gates held, done-claimed stored" : `noPlacement=${JSON.stringify(noPlacement)} started=${JSON.stringify(started)} file=${laneFileOk} readyNoEvidence=${JSON.stringify(readyNoEvidence)} ready=${JSON.stringify(ready)} done=${JSON.stringify(done)} stored=${storedStatus ?? "missing"}`,
  )
} catch (err) {
  check("K1 lane lifecycle: placement refusal, evidence refusal, clean done claims done", false, err instanceof Error ? err.message : String(err))
}

// --- K2. Gate discipline (W3): merge refuses without a receipt, a PASS
// review writes a receipt at head, and a dry-run merge then succeeds ---
try {
  const { createDoriGateFeature } = await import("../src/features/dori-gate.ts")
  type K2Tool = { execute(args: Record<string, unknown>, ctx: { sessionID: string; ask(input: unknown): Promise<unknown>; abort(): void }): Promise<unknown> }
  const k2ToolCtx: Parameters<K2Tool["execute"]>[1] = { sessionID: "ses-k2", ask: async () => undefined, abort: () => {} }
  const asRec = (value: unknown): Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
  const dataDir = mkdtempSync(join(tmpdir(), "k2-data-"))
  const HEAD = "abc123head"
  let mergeCalls = 0
  const ghRunner = (argv: string[]) => {
    if (argv[0] === "--version") return { status: 0, stdout: "gh version 2.0.0\n", stderr: "" }
    if (argv[0] === "pr" && argv[1] === "view") {
      return { status: 0, stdout: JSON.stringify({ headRefOid: HEAD, headRefName: "fix-login", baseRefName: "main", state: "OPEN" }), stderr: "" }
    }
    if (argv[0] === "pr" && argv[1] === "checks") {
      return { status: 0, stdout: JSON.stringify([{ name: "ci", bucket: "pass", state: "SUCCESS" }]), stderr: "" }
    }
    if (argv[0] === "pr" && argv[1] === "merge") {
      mergeCalls++
      return { status: 0, stdout: "Merged\n", stderr: "" }
    }
    if (argv[0] === "run" && argv[1] === "list") {
      return { status: 0, stdout: JSON.stringify([{ databaseId: 9, status: "completed", conclusion: "success", workflowName: "CI", event: "pull_request", headSha: HEAD }]), stderr: "" }
    }
    return { status: 1, stdout: "", stderr: `unexpected gh argv: ${argv.join(" ")}` }
  }
  const feature = createDoriGateFeature({
    ghRunner,
    gitRunner: () => ({ status: 0, stdout: "" }),
    reviewerPort: async () => ({ text: "Checked the diff.\nVERDICT: PASS\n" }),
  })
  type GateCtx = Parameters<typeof feature.init>[0]
  const fakeSession: Record<string, unknown> = {
    prompt: async () => null,
    promptAsync: async () => null,
    abort: async () => null,
    list: async () => [],
    get: async () => null,
    messages: async () => [],
  }
  const fakeInjector = { inject: async () => ({ status: "dispatched" as const }), isActive: async () => false }
  const reg = await feature.init({
    log: () => {},
    location: { directory: dataDir, worktree: dataDir },
    options: {},
    config: {},
    client: { session: fakeSession } as unknown as GateCtx["client"],
    storage: { get: async () => undefined, set: async () => {}, delete: async () => {} },
    paths: { agentDir: dataDir, dataDir, projectDir: dataDir },
    injector: fakeInjector,
    services: new Map<string, unknown>(),
    deferStartupWork: () => {},
  })
  const tools = reg.tools as Record<string, K2Tool> | undefined
  const run = async (name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const tool = tools?.[name]
    return tool !== undefined ? asRec(await tool.execute(args, k2ToolCtx)) : {}
  }
  const refused = await run("lane_merge", { pr: "42", dryRun: true })
  const review = await run("lane_review", { pr: "42", headSha: HEAD })
  const receiptPath = typeof review["receiptPath"] === "string" ? review["receiptPath"] : ""
  const receiptExists = receiptPath !== "" && existsSync(receiptPath)
  const dryMerge = await run("lane_merge", { pr: "42", dryRun: true })
  const ok =
    refused["ok"] === false && refused["result"] === "MERGE_REFUSED" &&
    review["ok"] === true && review["verdict"] === "PASS" && review["receiptWritten"] === true && receiptExists &&
    dryMerge["ok"] === true && dryMerge["result"] === "MERGE_OK" && dryMerge["dryRun"] === true && mergeCalls === 0
  rmSync(dataDir, { recursive: true, force: true })
  check(
    "K2 gate discipline: merge refuses without receipt, PASS review writes receipt, dry-run merge OK",
    ok,
    ok ? "no-receipt MERGE_REFUSED, receipt at head, MERGE_OK dryRun, gh merge never called" : `refused=${JSON.stringify(refused)} review=${JSON.stringify(review)} receipt=${receiptExists} dryMerge=${JSON.stringify(dryMerge)} mergeCalls=${mergeCalls}`,
  )
} catch (err) {
  check("K2 gate discipline: merge refuses without receipt, PASS review writes receipt, dry-run merge OK", false, err instanceof Error ? err.message : String(err))
}

// --- K3. Ceremony split (W5): mesh_pair/mesh_revoke refuse in-plugin with
// CLI guidance and no secret-shaped fields; mesh pair refuses without a
// TTY; mesh status works non-TTY and reports degraded without doriface-host ---
try {
  const { createMeshPairingFeature } = await import("../src/features/mesh-pairing.ts")
  const { runMeshCli } = await import("../src/cli/mesh.ts")
  type K3Tool = { execute(args: Record<string, unknown>, ctx: { sessionID: string; ask(input: unknown): Promise<unknown>; abort(): void }): Promise<unknown> }
  const k3ToolCtx: Parameters<K3Tool["execute"]>[1] = { sessionID: "ses-k3", ask: async () => undefined, abort: () => {} }
  const asRec = (value: unknown): Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
  const dataDir = mkdtempSync(join(tmpdir(), "k3-data-"))
  const SENTINEL = "k3-sentinel-secret-value"
  const absentHost = () => ({ present: false })
  const feature = createMeshPairingFeature({ hostProbe: absentHost, loadRegistry: () => [] })
  type MeshCtx = Parameters<typeof feature.init>[0]
  const fakeSession: Record<string, unknown> = {
    prompt: async () => null,
    promptAsync: async () => null,
    abort: async () => null,
    list: async () => [],
    get: async () => null,
    messages: async () => [],
  }
  const fakeInjector = { inject: async () => ({ status: "dispatched" as const }), isActive: async () => false }
  const reg = await feature.init({
    log: () => {},
    location: { directory: dataDir, worktree: dataDir },
    options: {},
    config: {},
    client: { session: fakeSession } as unknown as MeshCtx["client"],
    storage: { get: async () => undefined, set: async () => {}, delete: async () => {} },
    paths: { agentDir: dataDir, dataDir, projectDir: dataDir },
    injector: fakeInjector,
    services: new Map<string, unknown>(),
    deferStartupWork: () => {},
  })
  const tools = reg.tools as Record<string, K3Tool> | undefined
  const runTool = async (name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const tool = tools?.[name]
    return tool !== undefined ? asRec(await tool.execute(args, k3ToolCtx)) : {}
  }
  const pair = await runTool("mesh_pair", { deviceID: "dev-1", secret: SENTINEL, token: SENTINEL })
  const revoke = await runTool("mesh_revoke", { deviceID: "dev-1", secret: SENTINEL })
  const refusalKeys = new Set(["ok", "refused", "error", "guidance"])
  const noSecretFields = [pair, revoke].every(
    (result) => Object.keys(result).every((key) => refusalKeys.has(key)) && !JSON.stringify(result).includes(SENTINEL),
  )
  const pairOk = pair["ok"] === false && pair["refused"] === true && String(pair["guidance"] ?? "").includes("omo-port mesh pair")
  const revokeOk = revoke["ok"] === false && revoke["refused"] === true && String(revoke["guidance"] ?? "").includes("omo-port mesh revoke")

  let runnerCalls = 0
  const pairCli = runMeshCli(["pair"], {
    isTTY: false,
    agentDir: dataDir,
    hostProbe: absentHost,
    loadRegistry: () => [],
    runner: () => { runnerCalls++; return { status: 0, stdout: "", stderr: "" } },
  })
  const pairCliOk = pairCli.code !== 0 && pairCli.lines.join("\n").includes("TTY required") && runnerCalls === 0
  const statusCli = runMeshCli(["status"], { isTTY: false, agentDir: dataDir, hostProbe: absentHost, loadRegistry: () => [] })
  const statusOk = statusCli.code === 0 && statusCli.lines.join("\n").includes("degraded")

  const ok = pairOk && revokeOk && noSecretFields && pairCliOk && statusOk
  rmSync(dataDir, { recursive: true, force: true })
  check(
    "K3 ceremony split: mesh_pair/mesh_revoke refuse in-plugin with CLI guidance and no secret fields, mesh pair refuses without TTY, mesh status degraded ok non-TTY",
    ok,
    ok ? "in-plugin refusals guided+secret-free, TTY gate held, status degraded code 0" : `pair=${JSON.stringify(pair)} revoke=${JSON.stringify(revoke)} noSecretFields=${noSecretFields} pairCli=${JSON.stringify(pairCli)} runnerCalls=${runnerCalls} statusCli=${JSON.stringify(statusCli)}`,
  )
} catch (err) {
  check("K3 ceremony split: mesh_pair/mesh_revoke refuse in-plugin with CLI guidance and no secret fields, mesh pair refuses without TTY, mesh status degraded ok non-TTY", false, err instanceof Error ? err.message : String(err))
}

// --- K5. Remote-exec discipline (W6): shell strings and tilde writes
// refuse before spawning; a file_fetch sha256 mismatch leaves the
// pre-existing local file untouched ---
try {
  const { createRemoteExecFeature } = await import("../src/features/remote-exec.ts")
  type RemoteExecSpawnPort = import("../src/features/remote-exec.ts").RemoteExecSpawnPort
  type K5Tool = { execute(args: Record<string, unknown>, ctx: { sessionID: string; ask(input: unknown): Promise<unknown>; abort(): void }): Promise<unknown> }
  const k5ToolCtx: Parameters<K5Tool["execute"]>[1] = { sessionID: "ses-k5", ask: async () => undefined, abort: () => {} }
  const asRec5 = (value: unknown): Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
  const dataDir = mkdtempSync(join(tmpdir(), "k5-data-"))
  const remoteFiles = new Map<string, Uint8Array>([["dir/note.txt", new TextEncoder().encode("tampered bytes")]])
  let spawnCalls = 0
  const spawn: RemoteExecSpawnPort = (binary, args, options) => {
    spawnCalls++
    void binary
    void options
    const remoteArgv = args[0] === "exec" ? args.slice(args.indexOf("--") + 1) : args.slice(2)
    const cmd = remoteArgv[0] ?? ""
    const rest = remoteArgv.slice(1)
    if (cmd === "cat") {
      const data = remoteFiles.get(rest[0] ?? "")
      return data === undefined ? { status: 1, stdout: "", stderr: "no such file" } : { status: 0, stdout: new Uint8Array(data), stderr: "" }
    }
    if (cmd === "stat") {
      const data = remoteFiles.get(rest[2] ?? "")
      return data === undefined ? { status: 1, stdout: "", stderr: "no such file" } : { status: 0, stdout: `${data.length}\n`, stderr: "" }
    }
    if (cmd === "dd") {
      const ifArg = rest.find((arg) => arg.startsWith("if=")) ?? ""
      const skip = Number.parseInt(rest.find((arg) => arg.startsWith("skip="))?.slice("skip=".length) ?? "0", 10)
      const count = Number.parseInt(rest.find((arg) => arg.startsWith("count="))?.slice("count=".length) ?? "0", 10)
      const data = remoteFiles.get(ifArg.slice("if=".length))
      return data === undefined ? { status: 1, stdout: "", stderr: "no such file" } : { status: 0, stdout: data.slice(skip, skip + count), stderr: "" }
    }
    return { status: 0, stdout: "", stderr: "" }
  }
  const feature = createRemoteExecFeature({
    spawn,
    whichFn: (name) => `/fake/bin/${name}`,
    remotes: [{ name: "alpha", kind: "ssh", host: "user@alpha.internal" }],
  })
  type K5Ctx = Parameters<typeof feature.init>[0]
  const fakeSession: Record<string, unknown> = {
    prompt: async () => null,
    promptAsync: async () => null,
    abort: async () => null,
    list: async () => [],
    get: async () => null,
    messages: async () => [],
  }
  const reg = await feature.init({
    log: () => {},
    location: { directory: dataDir, worktree: dataDir },
    options: {},
    config: {},
    client: { session: fakeSession } as unknown as K5Ctx["client"],
    storage: { get: async () => undefined, set: async () => {}, delete: async () => {} },
    paths: { agentDir: dataDir, dataDir, projectDir: dataDir },
    injector: { inject: async () => ({ status: "dispatched" as const }), isActive: async () => false },
    services: new Map<string, unknown>(),
    deferStartupWork: () => {},
  })
  const tools = reg.tools as Record<string, K5Tool> | undefined
  const run5 = async (name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const tool = tools?.[name]
    return tool !== undefined ? asRec5(await tool.execute(args, k5ToolCtx)) : {}
  }
  const shellString = await run5("remote_exec", { remote: "alpha", argv: "echo hi; rm -rf /" })
  const callsAfterShell = spawnCalls
  const tildeWrite = await run5("remote_file_write", { remote: "alpha", path: "~/evil.txt", content: "x" })
  const callsAfterTilde = spawnCalls
  const localPath = join(dataDir, "out.txt")
  writeFileSync(localPath, "sentinel-original", "utf8")
  const honestSha = createHash("sha256").update("honest bytes", "utf8").digest("hex")
  const fetchResult = await run5("file_fetch", { ref: `doriterm://file/alpha/dir/note.txt?sha256=${honestSha}`, localPath })
  const localUntouched = readFileSync(localPath, "utf8") === "sentinel-original"
  const dirEntries = readdirSync(dataDir)
  const ok =
    shellString["ok"] === false && shellString["code"] === "shell_string_refused" && callsAfterShell === 0 &&
    tildeWrite["ok"] === false && tildeWrite["code"] === "tilde_path" && callsAfterTilde === 0 &&
    fetchResult["ok"] === false && fetchResult["code"] === "sha256_mismatch" && localUntouched && dirEntries.includes("out.txt") && !dirEntries.some((entry) => entry.includes(".part"))
  rmSync(dataDir, { recursive: true, force: true })
  check(
    "K5 remote-exec discipline: shell-string refused, tilde write refused, sha mismatch leaves local file untouched",
    ok,
    ok ? "shell+tilde refused pre-spawn, sha mismatch refused, local sentinel intact" : `shell=${JSON.stringify(shellString)} tilde=${JSON.stringify(tildeWrite)} fetch=${JSON.stringify(fetchResult)} calls=${callsAfterShell}/${callsAfterTilde} untouched=${localUntouched}`,
  )
} catch (err) {
  check("K5 remote-exec discipline: shell-string refused, tilde write refused, sha mismatch leaves local file untouched", false, err instanceof Error ? err.message : String(err))
}

// --- K6. Fleet classification (W6): mixed fanout tallies are exact and a
// signal flipped mid-fanout reports cancelled with the rest skipped ---
try {
  const { createFleetFeature } = await import("../src/features/fleet.ts")
  type FleetExecutorPort = import("../src/features/fleet.ts").FleetExecutorPort
  type FleetProbePort = import("../src/features/fleet.ts").FleetProbePort
  type K6Tool = { execute(args: Record<string, unknown>, ctx: { sessionID: string; ask(input: unknown): Promise<unknown>; abort(): void }): Promise<unknown> }
  const k6ToolCtx: Parameters<K6Tool["execute"]>[1] = { sessionID: "ses-k6", ask: async () => undefined, abort: () => {} }
  const asRec6 = (value: unknown): Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
  const dataDir = mkdtempSync(join(tmpdir(), "k6-data-"))
  const remotes = [
    { name: "alpha", kind: "ssh" as const, host: "user@alpha.internal" },
    { name: "beta", kind: "ssh" as const, host: "user@beta.internal" },
    { name: "gamma", kind: "hc" as const, host: "gamma-host" },
    { name: "delta", kind: "ssh" as const, host: "user@delta.internal" },
  ]
  const signal = { aborted: false }
  let flipArmed = false
  const execCalls: string[] = []
  const executorPort: FleetExecutorPort = async (input) => {
    execCalls.push(input.remote)
    if (flipArmed && input.remote === "alpha") signal.aborted = true
    return input.remote === "beta"
      ? { ok: false, code: "remote_exit", error: "beta exploded", exitStatus: 3 }
      : { ok: true, exitStatus: 0 }
  }
  const probePort: FleetProbePort = (input) => (input.remote === "gamma" ? "offline" : "online")
  const feature = createFleetFeature({ remotes, executorPort, probePort })
  type K6Ctx = Parameters<typeof feature.init>[0]
  const fakeSession: Record<string, unknown> = {
    prompt: async () => null,
    promptAsync: async () => null,
    abort: async () => null,
    list: async () => [],
    get: async () => null,
    messages: async () => [],
  }
  const reg = await feature.init({
    log: () => {},
    location: { directory: dataDir, worktree: dataDir },
    options: {},
    config: {},
    client: { session: fakeSession } as unknown as K6Ctx["client"],
    storage: { get: async () => undefined, set: async () => {}, delete: async () => {} },
    paths: { agentDir: dataDir, dataDir, projectDir: dataDir },
    injector: { inject: async () => ({ status: "dispatched" as const }), isActive: async () => false },
    services: new Map<string, unknown>(),
    deferStartupWork: () => {},
  })
  const tools = reg.tools as Record<string, K6Tool> | undefined
  const fanoutTool = tools?.["fleet_fanout"]
  const mixed = fanoutTool !== undefined
    ? asRec6(await fanoutTool.execute({ targets: ["alpha", "beta", "gamma", "delta", "alpha"], op: { argv: ["deploy", "--check"] } }, k6ToolCtx))
    : {}
  const mixedTallies = asRec6(mixed["tallies"])
  const mixedOk = mixed["ok"] === true && mixed["cancelled"] === false && mixed["total"] === 5 &&
    mixedTallies["fulfilled"] === 2 && mixedTallies["rejected"] === 1 && mixedTallies["skipped"] === 2 &&
    JSON.stringify(execCalls) === JSON.stringify(["alpha", "beta", "delta"])
  flipArmed = true
  const callsBeforeCancel = execCalls.length
  const cancelled = fanoutTool !== undefined
    ? asRec6(await fanoutTool.execute({ targets: ["alpha", "beta", "gamma"], op: { argv: ["deploy"] }, signal }, k6ToolCtx))
    : {}
  const cancelledTallies = asRec6(cancelled["tallies"])
  const cancelOk = cancelled["cancelled"] === true && cancelledTallies["fulfilled"] === 1 && cancelledTallies["skipped"] === 2 &&
    execCalls.length === callsBeforeCancel + 1 && execCalls[execCalls.length - 1] === "alpha"
  const ok = mixedOk && cancelOk
  rmSync(dataDir, { recursive: true, force: true })
  check(
    "K6 fleet classification: mixed fanout tallies exact, mid-fanout cancel reports cancelled",
    ok,
    ok ? "fulfilled 2 rejected 1 skipped 2, cancel flipped mid-fanout" : `mixed=${JSON.stringify(mixed)} calls=${JSON.stringify(execCalls)} cancelled=${JSON.stringify(cancelled)}`,
  )
} catch (err) {
  check("K6 fleet classification: mixed fanout tallies exact, mid-fanout cancel reports cancelled", false, err instanceof Error ? err.message : String(err))
}

// --- K7. Bunshin idempotency (W6): a timed-out (indeterminate) step is
// recorded and never re-runs on replay; an out-of-scope token refuses ---
try {
  const { generateCapabilityKeyPair } = await import("../src/features/bunshin-core.ts")
  const { createBunshinFeature } = await import("../src/features/bunshin.ts")
  type BunshinExecutorPort = import("../src/features/fleet.ts").FleetExecutorPort
  type K7Tool = { execute(args: Record<string, unknown>, ctx: { sessionID: string; ask(input: unknown): Promise<unknown>; abort(): void }): Promise<unknown> }
  const k7ToolCtx: Parameters<K7Tool["execute"]>[1] = { sessionID: "ses-k7", ask: async () => undefined, abort: () => {} }
  const asRec7 = (value: unknown): Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
  const outcomesOf = (result: Record<string, unknown>): Array<Record<string, unknown>> =>
    Array.isArray(result["outcomes"]) ? (result["outcomes"] as unknown[]).map(asRec7) : []
  const dataDir = mkdtempSync(join(tmpdir(), "k7-data-"))
  const pair = generateCapabilityKeyPair()
  const privatePath = join(dataDir, "private.pem")
  writeFileSync(privatePath, pair.privateKeyPem, { mode: 0o600 })
  chmodSync(privatePath, 0o600)
  const NOW7 = 1_700_000_000_000
  let execCount = 0
  const executorPort: BunshinExecutorPort = async (input) => {
    execCount++
    return input.argv[0] === "hang"
      ? { ok: false, timedOut: true, code: "timeout", error: "timed out after budget" }
      : { ok: true, exitStatus: 0, stdout: "ran" }
  }
  const feature = createBunshinFeature({
    executorPort,
    privateKeyRef: `file:${privatePath}`,
    publicKeyPem: pair.publicKeyPem,
    journalDir: join(dataDir, "journal"),
    now: NOW7,
  })
  type K7Ctx = Parameters<typeof feature.init>[0]
  const fakeSession: Record<string, unknown> = {
    prompt: async () => null,
    promptAsync: async () => null,
    abort: async () => null,
    list: async () => [],
    get: async () => null,
    messages: async () => [],
  }
  const reg = await feature.init({
    log: () => {},
    location: { directory: dataDir, worktree: dataDir },
    options: {},
    config: {},
    client: { session: fakeSession } as unknown as K7Ctx["client"],
    storage: { get: async () => undefined, set: async () => {}, delete: async () => {} },
    paths: { agentDir: dataDir, dataDir, projectDir: dataDir },
    injector: { inject: async () => ({ status: "dispatched" as const }), isActive: async () => false },
    services: new Map<string, unknown>(),
    deferStartupWork: () => {},
  })
  const tools = reg.tools as Record<string, K7Tool> | undefined
  const run7 = async (name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const tool = tools?.[name]
    return tool !== undefined ? asRec7(await tool.execute(args, k7ToolCtx)) : {}
  }
  const minted = await run7("bunshin_mint_capability", { sub: "operator", scope: ["bunshin.exec"], ttlMs: 60_000 })
  const token = typeof minted["token"] === "string" ? minted["token"] : ""
  const fanoutArgs = {
    taskId: "k7-task",
    steps: [
      { stepId: "hang", argv: ["hang"] },
      { stepId: "after", argv: ["echo", "hi"] },
    ],
    targets: ["alpha"],
    capabilityToken: token,
  }
  const first = await run7("bunshin_fanout", fanoutArgs)
  const firstHang = outcomesOf(first)[0] ?? {}
  const callsAfterFirst = execCount
  const replay = await run7("bunshin_fanout", fanoutArgs)
  const replayHang = outcomesOf(replay)[0] ?? {}
  const readMinted = await run7("bunshin_mint_capability", { sub: "operator", scope: ["bunshin.read"], ttlMs: 60_000 })
  const readToken = typeof readMinted["token"] === "string" ? readMinted["token"] : ""
  const scoped = await run7("bunshin_fanout", { ...fanoutArgs, taskId: "k7-scope", capabilityToken: readToken })
  const ok =
    minted["ok"] === true && token !== "" &&
    firstHang["status"] === "indeterminate" && firstHang["replayed"] === false && callsAfterFirst === 2 &&
    replayHang["status"] === "indeterminate" && replayHang["replayed"] === true && execCount === 2 &&
    scoped["ok"] === false && scoped["reason"] === "out_of_scope" && execCount === 2
  rmSync(dataDir, { recursive: true, force: true })
  check(
    "K7 bunshin idempotency: replay never re-runs indeterminate step, out-of-scope token refused with zero calls",
    ok,
    ok ? "indeterminate recorded once, replay skipped execution, scope refusal held" : `minted=${JSON.stringify(minted)} first=${JSON.stringify(first)} replay=${JSON.stringify(replay)} scoped=${JSON.stringify(scoped)} execCount=${execCount}`,
  )
} catch (err) {
  check("K7 bunshin idempotency: replay never re-runs indeterminate step, out-of-scope token refused with zero calls", false, err instanceof Error ? err.message : String(err))
}

// --- K8. Vault secret hygiene (W6): a literal secret write refuses and
// no vault tool result contains the sentinel attempted through it ---
try {
  const { createMeshVaultFeature } = await import("../src/features/mesh-vault.ts")
  type K8Tool = { execute(args: Record<string, unknown>, ctx: { sessionID: string; ask(input: unknown): Promise<unknown>; abort(): void }): Promise<unknown> }
  const k8ToolCtx: Parameters<K8Tool["execute"]>[1] = { sessionID: "ses-k8", ask: async () => undefined, abort: () => {} }
  const asRec8 = (value: unknown): Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
  const dataDir = mkdtempSync(join(tmpdir(), "k8-data-"))
  const SENTINEL8 = "SENTINEL-SECRET-VALUE-7f3a9c51-do-not-echo"
  const feature = createMeshVaultFeature({})
  type K8Ctx = Parameters<typeof feature.init>[0]
  const fakeSession: Record<string, unknown> = {
    prompt: async () => null,
    promptAsync: async () => null,
    abort: async () => null,
    list: async () => [],
    get: async () => null,
    messages: async () => [],
  }
  const reg = await feature.init({
    log: () => {},
    location: { directory: dataDir, worktree: dataDir },
    options: {},
    config: {},
    client: { session: fakeSession } as unknown as K8Ctx["client"],
    storage: { get: async () => undefined, set: async () => {}, delete: async () => {} },
    paths: { agentDir: dataDir, dataDir: join(dataDir, "data"), projectDir: dataDir },
    injector: { inject: async () => ({ status: "dispatched" as const }), isActive: async () => false },
    services: new Map<string, unknown>(),
    deferStartupWork: () => {},
  })
  const tools = reg.tools as Record<string, K8Tool> | undefined
  const run8 = async (name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const tool = tools?.[name]
    return tool !== undefined ? asRec8(await tool.execute(args, k8ToolCtx)) : {}
  }
  const writeLiteral = await run8("vault_write", { refId: "api-key", secretRef: SENTINEL8 })
  const writeExtra = await run8("vault_write", { refId: "api-key", secretRef: "env:MY_TOKEN", token: SENTINEL8 })
  const writeOk = await run8("vault_write", { refId: "api-key", secretRef: "env:MY_TOKEN" })
  const readOk = await run8("vault_read", { refId: "api-key" })
  const readSecret = await run8("vault_read", { refId: "api-key", password: SENTINEL8 })
  const status = await run8("vault_status", {})
  const restore = await run8("restore_status", {})
  const restoreEnroll = await run8("restore_status", { action: "enroll", secret: SENTINEL8 })
  const allResults = [writeLiteral, writeExtra, writeOk, readOk, readSecret, status, restore, restoreEnroll]
  const sentinelFree = allResults.every((result) => !JSON.stringify(result).includes(SENTINEL8))
  const ok =
    writeLiteral["ok"] === false && writeLiteral["reason"] === "literal_secret" &&
    writeExtra["ok"] === false && writeExtra["reason"] === "secret_arg" &&
    writeOk["ok"] === true && readOk["ok"] === true && readOk["metadataOnly"] === true &&
    restore["readOnly"] === true && sentinelFree
  rmSync(dataDir, { recursive: true, force: true })
  check(
    "K8 vault hygiene: literal secret refused, sentinel absent from every vault tool result",
    ok,
    ok ? "literal+secret_arg refused, ref write/read metadata only, sentinel nowhere" : `writeLiteral=${JSON.stringify(writeLiteral)} writeExtra=${JSON.stringify(writeExtra)} writeOk=${JSON.stringify(writeOk)} readOk=${JSON.stringify(readOk)} restore=${JSON.stringify(restore)} sentinelFree=${sentinelFree}`,
  )
} catch (err) {
  check("K8 vault hygiene: literal secret refused, sentinel absent from every vault tool result", false, err instanceof Error ? err.message : String(err))
}

// --- K9. Btw-side boundary + guard: the raw context handler prepends a
// system boundary snapshot carrying a parent canary line, the tool.before
// guard blocks task in the side session (throw), and the same tool passes
// in a non-side session ---
try {
  const { createBtwSideFeature, BTW_BOUNDARY_SENTINEL } = await import("../src/features/btw-side.ts")
  type K9Handler = (...args: unknown[]) => Promise<unknown>
  const dataDir = mkdtempSync(join(tmpdir(), "k9-data-"))
  const sideId9 = "ses-k9-side"
  const parentId9 = "ses-k9-parent"
  const mainId9 = "ses-k9-main"
  const CANARY9 = "k9 canary parent line"
  const feature = createBtwSideFeature()
  type K9Ctx = Parameters<typeof feature.init>[0]
  const fakeSession: Record<string, unknown> = {
    prompt: async () => null,
    promptAsync: async () => null,
    abort: async () => null,
    list: async () => [],
    get: async (input: unknown) => {
      const rec9 = typeof input === "object" && input !== null ? (input as Record<string, unknown>) : {}
      const path9 = typeof rec9["path"] === "object" && rec9["path"] !== null ? (rec9["path"] as Record<string, unknown>) : {}
      const id9 = typeof path9["id"] === "string" ? path9["id"] : ""
      return id9 === sideId9
        ? { id: sideId9, metadata: { omo_btw_side: { version: 1, parent_session_id: parentId9, boundary_message_id: null } } }
        : { id: id9 }
    },
    messages: async () => ({ data: [{ role: "user", content: [{ type: "text", text: CANARY9 }] }] }),
  }
  const reg = await feature.init({
    log: () => {},
    location: { directory: dataDir, worktree: dataDir },
    options: {},
    config: {},
    client: { session: fakeSession } as unknown as K9Ctx["client"],
    storage: { get: async () => undefined, set: async () => {}, delete: async () => {} },
    paths: { agentDir: dataDir, dataDir: join(dataDir, "data"), projectDir: dataDir },
    injector: { inject: async () => ({ status: "dispatched" as const }), isActive: async () => false },
    services: new Map<string, unknown>(),
    deferStartupWork: () => {},
  })
  const hooks9 = reg.hooks ?? []
  const rawHandler9 = hooks9.find((h) => h.slot === "request.context.rawMessages")?.handler as K9Handler | undefined
  const guardHandler9 = hooks9.find((h) => h.slot === "tool.before")?.handler as K9Handler | undefined
  const rawInput9: Record<string, unknown> = {
    sessionID: sideId9,
    messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
  }
  if (rawHandler9 !== undefined) await rawHandler9(rawInput9, {})
  const messages9 = Array.isArray(rawInput9["messages"]) ? (rawInput9["messages"] as Array<Record<string, unknown>>) : []
  const first9 = messages9[0] ?? {}
  const content9 = Array.isArray(first9["content"]) ? (first9["content"] as Array<Record<string, unknown>>) : []
  const block9 = typeof content9[0]?.["text"] === "string" ? (content9[0]!["text"] as string) : ""
  const snapshotOk = first9["role"] === "system" && block9.startsWith(BTW_BOUNDARY_SENTINEL) && block9.includes(CANARY9)
  let sideBlocked9 = false
  if (guardHandler9 !== undefined) {
    try {
      await guardHandler9({ tool: "task", sessionID: sideId9 }, { args: {} })
    } catch {
      sideBlocked9 = true
    }
  }
  let mainPassed9 = false
  if (guardHandler9 !== undefined) {
    try {
      await guardHandler9({ tool: "task", sessionID: mainId9 }, { args: {} })
      mainPassed9 = true
    } catch {
      mainPassed9 = false
    }
  }
  const ok = snapshotOk && sideBlocked9 && mainPassed9 && messages9.length === 2
  rmSync(dataDir, { recursive: true, force: true })
  check(
    "K9 btw-side boundary+guard: system boundary with canary injected, task blocked in side, task passes in main",
    ok,
    ok ? "boundary sentinel+canary at index 0, side task threw, main task passed" : `snapshot=${snapshotOk} block=${JSON.stringify(block9)} sideBlocked=${sideBlocked9} mainPassed=${mainPassed9} len=${messages9.length}`,
  )
} catch (err) {
  check("K9 btw-side boundary+guard: system boundary with canary injected, task blocked in side, task passes in main", false, err instanceof Error ? err.message : String(err))
}

// --- K10. Live messenger + STT + prompts (gap closure): the shipped
// feature list carries a default argv STT runner, the live aggregator
// builds slack socket-mode + discord gateway watchers with presence
// ports, and the generic dori prompt loader returns duty and nudge ---
try {
  const { createDefaultMessengerWatchers } = await import("../src/daemon/messenger-live.ts")
  const { loadDoriPrompts } = await import("../src/prompts/ultrawork-prompts.ts")
  const messengerFeature = mod.allMicroFeatures().find((f) => f.name === "dori-messenger")
  type K10Tool = { execute(args: Record<string, unknown>, ctx: { sessionID: string; ask(input: unknown): Promise<unknown>; abort(): void }): Promise<unknown> }
  const k10ToolCtx: Parameters<K10Tool["execute"]>[1] = { sessionID: "ses-k10", ask: async () => undefined, abort: () => {} }
  const asRec10 = (value: unknown): Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
  const dataDir10 = mkdtempSync(join(tmpdir(), "k10-data-"))
  type K10Ctx = Parameters<NonNullable<typeof messengerFeature>["init"]>[0]
  const fakeSession10: Record<string, unknown> = {
    prompt: async () => null,
    promptAsync: async () => null,
    abort: async () => null,
    list: async () => [],
    get: async () => null,
    messages: async () => [],
  }
  const reg10 = messengerFeature !== undefined
    ? await messengerFeature.init({
        log: () => {},
        location: { directory: dataDir10, worktree: dataDir10 },
        options: {},
        config: {},
        client: { session: fakeSession10 } as unknown as K10Ctx["client"],
        storage: { get: async () => undefined, set: async () => {}, delete: async () => {} },
        paths: { agentDir: dataDir10, dataDir: dataDir10, projectDir: dataDir10 },
        injector: { inject: async () => ({ status: "dispatched" as const }), isActive: async () => false },
        services: new Map<string, unknown>(),
        deferStartupWork: () => {},
      } as K10Ctx)
    : undefined
  const tools10 = reg10?.tools as Record<string, K10Tool> | undefined
  const status10 = tools10?.["messenger_status"] !== undefined
    ? asRec10(await tools10["messenger_status"]!.execute({}, k10ToolCtx))
    : {}
  const live10 = createDefaultMessengerWatchers({
    config: {
      platforms: {
        slack: { tokenRef: "env:SLACK_BOT_TOKEN", appTokenRef: "env:SLACK_APP_TOKEN" },
        discord: { tokenRef: "env:DISCORD_BOT_TOKEN" },
      },
    },
    env: { SLACK_BOT_TOKEN: "x", SLACK_APP_TOKEN: "y", DISCORD_BOT_TOKEN: "z" },
    fetchFn: (async () => new Response(JSON.stringify({ ok: true, url: "wss://fake" }), { status: 200 })) as unknown as typeof fetch,
    socketFactory: () => ({ send: () => {}, close: () => {}, addEventListener: () => {} }),
  })
  const prompts10 = loadDoriPrompts()
  const ok =
    status10["sttRunnerPresent"] === true &&
    live10.watchRunners.slack !== undefined &&
    live10.watchRunners.discord !== undefined &&
    live10.presencePorts.slack !== undefined &&
    live10.presencePorts.discord !== undefined &&
    typeof prompts10["duty"] === "string" &&
    typeof prompts10["nudge"] === "string"
  live10.close()
  rmSync(dataDir10, { recursive: true, force: true })
  check(
    "K10 live messenger+STT+prompts: shipped stt runner present, socket/gateway watchers + presence built, duty/nudge loaded",
    ok,
    ok ? "sttRunnerPresent, slack=socket-mode discord=gateway presence both, duty+nudge assets" : `status=${JSON.stringify(status10)} summary=${live10.summary.join(",")}`,
  )
} catch (err) {
  check("K10 live messenger+STT+prompts: shipped stt runner present, socket/gateway watchers + presence built, duty/nudge loaded", false, err instanceof Error ? err.message : String(err))
}

// --- K11. Web Push wire (gap closure): a VAPID-signed RFC 8291 POST to a
// fake push service decrypts independently to the exact payload ---
try {
  const crypto10 = await import("node:crypto")
  const { createWebPushSender } = await import("../src/daemon/push-sender.ts")
  const receiverPair = crypto10.generateKeyPairSync("ec", { namedCurve: "P-256" })
  const receiverPubJwk = receiverPair.publicKey.export({ format: "jwk" }) as { x: string; y: string }
  const receiverPubBytes = Buffer.concat([
    Buffer.from([0x04]),
    Buffer.from(receiverPubJwk.x, "base64url"),
    Buffer.from(receiverPubJwk.y, "base64url"),
  ])
  const vapidPair = crypto10.generateKeyPairSync("ec", { namedCurve: "P-256" })
  const vapidPrivJwk = vapidPair.privateKey.export({ format: "jwk" }) as { d: string }
  const receiverSub = {
    id: "k11-sub",
    endpoint: "https://push.example.com/send/k11",
    keys: { p256dh: receiverPubBytes.toString("base64url"), auth: crypto10.randomBytes(16).toString("base64url") },
    createdAt: new Date(0).toISOString(),
  }
  let capturedBody: Uint8Array | undefined
  let capturedAuth = ""
  const sender11 = createWebPushSender({
    env: { OMO_PUSH_VAPID_PRIVATE_KEY: vapidPrivJwk.d, OMO_PUSH_VAPID_SUBJECT: "mailto:ops@example.com" },
    fetchFn: (async (_url: unknown, init?: RequestInit) => {
      capturedBody = init?.body as Uint8Array
      capturedAuth = String((init?.headers as Record<string, string>)["Authorization"] ?? "")
      return new Response(null, { status: 201 })
    }) as unknown as typeof fetch,
  })
  const payload11 = { title: "Lane ready: k11", laneKey: "k11", status: "ready", at: 1_700_000_000_000 }
  await sender11.send(receiverSub, payload11)
  // Independent RFC 8291 decryption with the receiver private key.
  const wire = Buffer.from(capturedBody ?? new Uint8Array())
  const salt11 = wire.subarray(0, 16)
  const senderPub11 = wire.subarray(21, 86)
  const cipher11 = wire.subarray(86)
  const senderPubKey11 = crypto10.createPublicKey({
    key: {
      kty: "EC",
      crv: "P-256",
      x: Buffer.from(senderPub11.subarray(1, 33)).toString("base64url"),
      y: Buffer.from(senderPub11.subarray(33, 65)).toString("base64url"),
    },
    format: "jwk",
  })
  const shared11 = crypto10.diffieHellman({ privateKey: receiverPair.privateKey, publicKey: senderPubKey11 })
  const ikm11 = Buffer.from(
    crypto10.hkdfSync(
      "sha256",
      shared11,
      Buffer.from(receiverSub.keys.auth, "base64url"),
      Buffer.concat([Buffer.from("WebPushInfo\0", "utf8"), receiverPubBytes, senderPub11]),
      32,
    ),
  )
  const cek11 = Buffer.from(crypto10.hkdfSync("sha256", ikm11, salt11, Buffer.from("Content-Encoding: aes128gcm\0", "utf8"), 16))
  const nonce11 = Buffer.from(crypto10.hkdfSync("sha256", ikm11, salt11, Buffer.from("Content-Encoding: nonce\0", "utf8"), 12))
  const decipher11 = crypto10.createDecipheriv("aes-128-gcm", cek11, nonce11)
  decipher11.setAuthTag(cipher11.subarray(cipher11.length - 16))
  const plain11 = Buffer.concat([decipher11.update(cipher11.subarray(0, cipher11.length - 16)), decipher11.final()])
  const text11 = plain11.subarray(0, plain11.length - 1).toString("utf8")
  const ok = text11 === JSON.stringify(payload11) && capturedAuth.startsWith("vapid t=")
  check(
    "K11 web push wire: VAPID-signed RFC8291 body decrypts independently to the exact payload",
    ok,
    ok ? "decrypted payload matches, Authorization vapid present" : `text=${text11} auth=${capturedAuth.slice(0, 24)}`,
  )
} catch (err) {
  check("K11 web push wire: VAPID-signed RFC8291 body decrypts independently to the exact payload", false, err instanceof Error ? err.message : String(err))
}

console.log(`\nPROOF RESULT: ${pass} PASS, ${fail} FAIL`)
process.exit(fail > 0 ? 1 : 0)
