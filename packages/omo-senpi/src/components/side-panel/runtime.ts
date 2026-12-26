import { userHomeDir } from "@oh-my-opencode/utils/home-directory"

import { isAutoAgentValue, resolveAutoIdentity, resolveMemoryIdentity } from "@oh-my-opencode/memory-core"
import type { OmoSidePanelSettings } from "@oh-my-opencode/omo-config-core"

import type { ComponentContext, SenpiExtensionAPI } from "../../extension/types"
import { loadSenpiOmoConfig } from "../config-resolution"
import { getOmoNativeStateDir, OMO_SENPI_VERSION } from "../telemetry/product-identity"
import {
  FILE_VISIBLE_ROWS,
  GIT_REFRESH_FLOOR_MS,
  GOAL_OBJECTIVE_COLUMNS,
  LIVE_REFRESH_MS,
  TASK_REFRESH_MS,
  MEMORY_REFRESH_FLOOR_MS,
  TOOL_VISIBLE_ROWS,
} from "./constants"
import { openFileDiff, runDiffCommand, type PanelCommandContext } from "./commands"
import { panelContextFrom } from "./context"
import { asRecord } from "./guards"
import { panelFactsFrom, type PanelHostFacts } from "./data/facts"
import { panelDiagnostics } from "./data/diagnostics"
import { loadConfiguredMcpServers } from "./data/mcp-config"
import { panelTodosFromBranch } from "./data/todos"
import { childOutputRows } from "./data/child-output"
import { createPanelGoalReader } from "./data/goal"
import { createPanelMemoryReader } from "./data/memory"
import { loadConfiguredAgents } from "./data/agents-config"
import { panelChildrenFromRecords, type PanelTaskRecord } from "./data/task-records"
import { readGitStatus, type PanelExec } from "./git/read"
import { sanitizeTerminalText } from "./format/sanitize"
import { wrapVisible } from "./format/truncate"
import { findGitRoot, readGitBranch } from "./git/repo"
import { createPanelHostSurface } from "./host-surface"
import type { PanelAction } from "./links"
import { openPanelViewer } from "./popups/open"
import { claimRegularModeNotice, REGULAR_MODE_NOTICE_MESSAGE } from "./regular-mode-notice"
import { buildAgentCardRows, groupAgents, type PanelConfiguredAgent } from "./sections/agents"
import type { PanelDiagnostics } from "./sections/diagnostics"
import type { PanelTodoSummary } from "./sections/todos"
import { buildMemoryDetailRows } from "./sections/memory"
import type { PanelGitStatus } from "./sections/files"
import { discoverSkills } from "./data/skills"
import type { PanelSkill } from "./types"
import { buildSkillListRows, skillCounts } from "./sections/skills"
import { buildPanelRows } from "./rows"
import { createPanelStore } from "./store"
import type {
  PanelGoal,
  PanelMcpServer,
  PanelHostSurface,
  PanelMemory,
  PanelMemoryIdentity,
  PanelRow,
  PanelTimerHandle,
  PanelTimers,
  PanelUi,
} from "./types"
import { createCredentialReader, type UsageCredentialSource } from "./usage/credentials"
import { createEngineUsageSource, type UsageSource } from "./usage/engine-source"
import { resolvePanelWidth } from "./width"

export interface SidePanelRuntimeOptions {
  /** Configured agents; injected so tests never read the developer's own agent files. */
  readonly readConfiguredAgents?: (input: {
    readonly env: Record<string, string | undefined>
    readonly homeDir: string
    readonly projectDir: string
  }) => readonly PanelConfiguredAgent[]

  /** Injectable so tests can attach a renderer synchronously. */
  readonly defer?: (callback: () => void) => void
  /** Injectable so the live-refresh cadence is deterministic under test. */
  readonly timers?: PanelTimers
  readonly now?: () => number
  /** Delegated children come from the task engine's own store; injected here for tests. */
  readonly readTaskRecords?: (cwd: string) => readonly PanelTaskRecord[] | Promise<readonly PanelTaskRecord[]>
  /** The session's goal, read from the host's store path; injected so tests never read a disk. */
  readonly readGoal?: (path: string | undefined) => PanelGoal | undefined
  /** Which memory identity this session writes to; injected so tests never probe a memory root. */
  readonly resolveMemory?: (cwd: string) => PanelMemoryIdentity | undefined
  /** What memory is holding for this session; injected so tests never read a disk. */
  readonly readMemory?: (
    identity: PanelMemoryIdentity | undefined,
    sessionId: string | undefined,
  ) => Promise<PanelMemory | undefined>
  /** A clicked child shows its own work; injected so tests never read a state dir. */
  readonly readChildOutput?: (cwd: string, taskId: string) => Promise<readonly PanelRow[]>
  /** Injectable so the git reads are exercised without spawning anything. */
  readonly exec?: PanelExec
  readonly findGitRoot?: (cwd: string) => string | undefined
  readonly readGitBranch?: (root: string) => string | undefined
  /** Sees each refresh the panel starts without the host waiting on it, so a test can wait instead. */
  readonly track?: (work: Promise<void>) => void
  /** Which account is serving, read from the credential files; injected so tests never read a home. */
  readonly usage?: {
    readonly readCredentials?: () => UsageCredentialSource
  }
  /** Where the regular-mode notice claim marker lives; injected so tests never touch a real install. */
  readonly regularNoticeStateDir?: string
}

const globalTimers: PanelTimers = {
  set: (callback, ms) => setTimeout(callback, ms),
  clear: (handle) => clearTimeout(handle as Parameters<typeof clearTimeout>[0]),
}

/** What the registration shell in `index.ts` hands each event to, once the panel is on. */
export interface SidePanelController {
  sessionStart(settings: OmoSidePanelSettings, eventCtx: unknown): Promise<undefined>
  refresh(eventCtx: unknown): undefined
  toolStart(payload: unknown, eventCtx: unknown): undefined
  toolEnd(): undefined
  input(): undefined
  teardown(): undefined
  runDiffCommand(commandCtx: PanelCommandContext): Promise<void>
}

/**
 * The side panel: an opt-in right column carrying what the session is doing.
 *
 * This module is the panel's implementation and ships as its own bundle (`omo-side-panel.js`):
 * `index.ts` imports it on the first session that has the panel on, so a session without the
 * panel never loads a byte of it. The host coupling lives entirely in `host-surface.ts`, and every
 * row is assembled by pure builders that never touch the host.
 */
export function createSidePanelController(
  pi: SenpiExtensionAPI,
  ctx: ComponentContext,
  options: SidePanelRuntimeOptions = {},
): SidePanelController {
  const timers = options.timers ?? globalTimers
  const now = options.now ?? Date.now
  const store = createPanelStore(now)
  const readTaskRecords = options.readTaskRecords ?? createRecordReader()
  const readChildOutput = options.readChildOutput ?? createChildOutputReader()
  const readGoal = options.readGoal ?? createPanelGoalReader()
  const resolveMemory = options.resolveMemory ?? defaultResolveMemory
  const readMemory = options.readMemory ?? createPanelMemoryReader()
  const locateGit = options.findGitRoot ?? findGitRoot
  const branchOf = options.readGitBranch ?? readGitBranch
  // Bound to the host so the method keeps its own receiver, the way the memory palace
  // command reaches `ctx.exec`.
  const hostExec = pi.exec
  const exec: PanelExec | undefined =
    options.exec ??
    (hostExec === undefined ? undefined : (command, args, execOptions) => hostExec.call(pi, command, args, execOptions))
  let git: PanelGitStatus | undefined
  let gitRoot: string | undefined
  let branch: string | undefined
  let gitReadAt = 0
  let active: OmoSidePanelSettings | undefined
  // Bumped on teardown: a read that started for one session must not land in the next.
  let epoch = 0

  let surface: PanelHostSurface | undefined
  let usage: UsageSource | undefined
  let hostUi: PanelUi | undefined
  let goal: PanelGoal | undefined
  let memory: PanelMemory | undefined
  let memoryIdentity: PanelMemoryIdentity | undefined
  let memoryReadAt = 0
  let facts: PanelHostFacts = {}
  let configuredAgents: readonly PanelConfiguredAgent[] = []
  let skills: readonly PanelSkill[] = []
  const collapsedSections = new Set<string>()
  let mcpServers: readonly PanelMcpServer[] = []
  let todos: PanelTodoSummary | undefined
  let diagnostics: PanelDiagnostics | undefined
  let sessionTitle: string | undefined
  let startedAt: number | undefined
  let liveTimer: PanelTimerHandle | undefined
  let taskTimer: PanelTimerHandle | undefined
  // Tools whose call can spawn child agents. `eval` counts because its agent() bridge runs the
  // task tool inside one cell, so the panel sees no `task` tool event of its own.
  const delegationDepth = { value: 0 }
  const cwd = pi.cwd ?? process.cwd()

  /**
   * The host awaits extension handlers on tool, message and turn events, and every tool call queues
   * behind them, while a refresh can wait on three git processes and the task and memory stores. So
   * the handlers start it here and return; the epoch checks drop whatever lands after its session.
   */
  const background = (work: Promise<unknown>): undefined => {
    const settled = work.then(
      () => undefined,
      (error: unknown) => {
        ctx.logger.debug?.("omo-senpi side panel: refresh failed", { error: String(error) })
      },
    )
    options.track?.(settled)
    return undefined
  }

  const anyChildRunning = (): boolean =>
    store.state().children.some((child) => child.status === "running" || child.status === "queued")

  const stopLiveRefresh = (): void => {
    delegationDepth.value = 0
    if (liveTimer === undefined) return
    timers.clear(liveTimer)
    liveTimer = undefined
  }

  const stopTaskRefresh = (): void => {
    if (taskTimer === undefined) return
    timers.clear(taskTimer)
    taskTimer = undefined
  }

  /** The task tool creates its child record after tool_start; look once more when it exists. */
  const scheduleTaskRefresh = (eventCtx: unknown): void => {
    if (taskTimer !== undefined || surface === undefined) return
    taskTimer = timers.set(() => {
      taskTimer = undefined
      if (surface === undefined) return
      background(refresh(eventCtx))
    }, TASK_REFRESH_MS)
  }

  // A running child's elapsed time has to tick without an event to hang it on; when nothing
  // is running the timer stops, so an idle session costs no wakeups.
  const scheduleLiveRefresh = (): void => {
    if (liveTimer !== undefined || surface === undefined) return
    if (delegationDepth.value === 0 && !anyChildRunning()) return
    liveTimer = timers.set(() => {
      liveTimer = undefined
      // Re-read the store every tick: a child spawned inside one long tool call (eval agent(),
      // a daemon-hosted child) appears after tool_start, and repainting alone never sees it.
      const tick = refreshChildren().catch((error: unknown) => {
        ctx.logger.debug?.("omo-senpi side panel: child refresh failed", { error: String(error) })
      })
      options.track?.(tick)
      void tick.then(() => {
        surface?.requestRender()
        scheduleLiveRefresh()
      })
    }, LIVE_REFRESH_MS)
  }

  /**
   * Git is read on a floor rather than a watcher: a burst of edits inside one turn would
   * otherwise spawn a process per tool call, and a recursive fs watch burns the machine's
   * scarce inotify instances for a section that only needs to be right within a second.
   */
  const refreshGit = async (force: boolean): Promise<void> => {
    if (gitRoot === undefined || exec === undefined) return
    const at = now()
    if (!force && at - gitReadAt < GIT_REFRESH_FLOOR_MS) return
    gitReadAt = at
    branch = branchOf(gitRoot)
    const started = epoch
    const next = await readGitStatus(exec, gitRoot)
    if (next === undefined || started !== epoch) return
    git = next
    surface?.requestRender()
  }

  /**
   * Memory sits on a floor for the same reason git does: the block costs the park read plus a
   * directory listing of the facts queue, and neither a park transition (three failed
   * reflection runs) nor the backlog can move between two tool calls of one turn.
   */
  const refreshMemory = async (force: boolean): Promise<void> => {
    if (memoryIdentity === undefined) return
    const at = now()
    if (!force && at - memoryReadAt < MEMORY_REFRESH_FLOOR_MS) return
    memoryReadAt = at
    const started = epoch
    const next = await readMemory(memoryIdentity, facts.sessionId)
    if (next === undefined || started !== epoch) return
    memory = next
    surface?.requestRender()
  }

  const refreshTodos = async (eventCtx: unknown): Promise<void> => {
    if (active?.sections.todos !== true) return
    const manager = asRecord(eventCtx)?.["sessionManager"]
    const getBranch = asRecord(manager)?.["getBranch"]
    if (typeof getBranch !== "function") {
      todos = undefined
      return
    }
    try {
      todos = panelTodosFromBranch(await getBranch.call(manager))
    } catch {
      todos = undefined
    }
  }

  const refreshChildren = async (): Promise<void> => {
    const sessionId = facts.sessionId
    // Children feed the agents block and the session's child spend; with both off, nothing reads them.
    if (sessionId === undefined || active === undefined || !(active.sections.agents || active.sections.session)) return
    const started = epoch
    let records: readonly PanelTaskRecord[] = []
    try {
      records = await readTaskRecords(cwd)
    } catch (error) {
      ctx.logger.debug?.("omo-senpi side panel: task records unreadable", { error: String(error) })
      return
    }
    if (started !== epoch) return
    let changed = false
    for (const update of panelChildrenFromRecords(records, sessionId)) {
      if (store.upsertChild(update)) changed = true
    }
    if (changed) {
      surface?.requestRender()
      scheduleLiveRefresh()
    }
  }

  /**
   * What an activated row opens. A clicked row and `/side-panel-diff` land in the same
   * viewer, so there is exactly one place that knows what a row means.
   */
  const openAction = async (action: PanelAction): Promise<void> => {
    const ui = hostUi
    if (ui === undefined) return
    if (action.kind === "skills") {
      const counts = skillCounts(skills)
      await openPanelViewer(
        ui,
        `Skills  ${counts.usable}/${counts.total}`,
        buildSkillListRows(skills, GOAL_OBJECTIVE_COLUMNS),
      )
      return
    }
    if (action.kind === "section") {
      if (collapsedSections.has(action.id)) collapsedSections.delete(action.id)
      else collapsedSections.add(action.id)
      surface?.requestRender()
      return
    }
    if (action.kind === "file") {
      const status = git
      if (status === undefined || exec === undefined) return
      const file = status.files.find((entry) => entry.path === action.path)
      if (file === undefined) {
        // The column can be a moment behind the tree: a file may have been committed since.
        ui.notify(sanitizeTerminalText(`${action.path} is no longer listed as changed.`), "info")
        return
      }
      await openFileDiff(ui, exec, status, file)
      return
    }
    if (action.kind === "memory") {
      if (memory === undefined) return
      await openPanelViewer(ui, "memory", buildMemoryDetailRows(memory, now()))
      return
    }
    if (action.kind === "goal") {
      if (goal === undefined) return
      await openPanelViewer(
        ui,
        "goal",
        wrapVisible(goal.objective, GOAL_OBJECTIVE_COLUMNS).map((text) => ({ text })),
      )
      return
    }
    const child = store.state().children.find((entry) => entry.id === action.id)
    if (child === undefined) {
      // A configured agent that never ran still opens a card: it can say what model it would use.
      const configured = configuredAgents.find((agent) => agent.name === action.id)
      if (configured === undefined) return
      const group = groupAgents([], [configured])[0]
      if (group === undefined) return
      await openPanelViewer(ui, `${configured.name}  (agent)`, buildAgentCardRows(group, now()))
      return
    }
    // The card is the header; what the child actually did is the body, and the point.
    const group = groupAgents(store.state().children, configuredAgents).find((entry) => entry.name === child.name)
    if (group === undefined) return
    const output = await readChildOutput(cwd, child.id)
    const rows: readonly PanelRow[] = [...buildAgentCardRows(group, now()), { text: "" }, ...output]
    await openPanelViewer(ui, `${group.name}  (agent)`, rows)
  }

  const refresh = async (eventCtx: unknown): Promise<undefined> => {
    if (surface === undefined) return undefined
    // A session is named, or first speaks, after session_start: re-read both here.
    sessionTitle = facts.sessionName ?? sessionTitle ?? (await firstUserLine(eventCtx))
    facts = { ...facts, ...panelFactsFrom(eventCtx) }
    // senpi publishes no goal event an extension can subscribe to, so the store is re-read on
    // the ordinary refresh; an unchanged file costs one stat and nothing more.
    if (active?.sections.goal === true) goal = readGoal(facts.goalStoreFile)
    surface.requestRender()
    // A credential-pool rotation must show at once: the numbers on screen would otherwise keep
    // naming the account the session just moved off. Two small file reads, no network.
    usage?.refresh()
    await Promise.all([refreshChildren(), refreshGit(false), refreshMemory(false), refreshTodos(eventCtx)])
    scheduleLiveRefresh()
    return undefined
  }

  const firstUserLine = async (eventCtx: unknown): Promise<string | undefined> => {
    const manager = asRecord(eventCtx)?.["sessionManager"]
    const getBranch = asRecord(manager)?.["getBranch"]
    if (typeof getBranch !== "function") return undefined
    try {
      const entries = (await getBranch.call(manager)) as readonly unknown[]
      for (const entry of entries) {
        const message = asRecord(asRecord(entry)?.["message"])
        if (message?.["role"] !== "user") continue
        const content = message["content"]
        const text = Array.isArray(content)
          ? content.map((part) => asRecord(part)?.["text"]).find((value) => typeof value === "string")
          : undefined
        if (typeof text !== "string") continue
        const line = text.split("\n").map((part) => part.trim()).find((part) => part !== "")
        if (line !== undefined) return line.length > 60 ? `${line.slice(0, 57)}…` : line
      }
      return undefined
    } catch {
      return undefined
    }
  }

  const teardown = (): undefined => {
    mcpServers = []
    todos = undefined
    diagnostics = undefined
    epoch += 1
    stopLiveRefresh()
    stopTaskRefresh()
    usage?.stop()
    usage = undefined
    surface?.dispose()
    surface = undefined
    delete process.env.OMO_SIDE_PANEL
    hostUi = undefined
    goal = undefined
    memory = undefined
    memoryIdentity = undefined
    memoryReadAt = 0
    // What the session being left showed must not reach the next one. Facts, start time and
    // settings need no reset: sessionStart replaces them before anything reads them again.
    store.reset()
    git = undefined
    gitRoot = undefined
    branch = undefined
    return undefined
  }

  const sessionStart = async (settings: OmoSidePanelSettings, eventCtx: unknown): Promise<undefined> => {
    if (surface !== undefined) return undefined
    const context = panelContextFrom(eventCtx)
    if (context === undefined) {
      ctx.logger.debug?.("omo-senpi side panel: host context carries no ui, staying dark")
      return undefined
    }
    facts = panelFactsFrom(eventCtx)
    const readAgentConfig =
      options.readConfiguredAgents ??
      ((input: { env: Record<string, string | undefined>; homeDir: string; projectDir: string }) =>
        loadConfiguredAgents(input))
    configuredAgents = readAgentConfig({ env: process.env, homeDir: userHomeDir(), projectDir: cwd })
    if (settings.sections.mcp) {
      const registered = ((): readonly PanelMcpServer[] => {
        const list = pi.getMcpServers
        if (list === undefined) return []
        try {
          const mapped = list.call(pi) as readonly { name?: unknown; config?: unknown }[]
          return mapped.flatMap((entry) => {
            const name = typeof entry?.name === "string" ? entry.name : undefined
            if (name === undefined) return []
            const config = asRecord(entry.config) ?? {}
            const declared = typeof config["type"] === "string" ? config["type"] : undefined
            const lifecycle = typeof config["lifecycle"] === "string" ? config["lifecycle"] : undefined
            const transport =
              declared === "stdio" || declared === "http" || declared === "sse" ? declared : "other"
            return [
              {
                name,
                transport,
                enabled: config["enabled"] !== false,
                connected: true,
                ...(lifecycle === undefined ? {} : { lifecycle }),
              } as PanelMcpServer,
            ]
          })
        } catch {
          return []
        }
      })()
      mcpServers = loadConfiguredMcpServers({ agentHome: userHomeDir(), cwd, registered })
    }
    if (settings.sections.todos) {
      const manager = asRecord(eventCtx)?.["sessionManager"]
      const getBranch = asRecord(manager)?.["getBranch"]
      if (typeof getBranch === "function") {
        try {
          todos = panelTodosFromBranch(await getBranch.call(manager))
        } catch {
          todos = undefined
        }
      }
    }
    if (settings.sections.diagnostics) diagnostics = panelDiagnostics()
    if (settings.sections.skills) skills = discoverSkills(cwd)
    sessionTitle = facts.sessionName ?? (await firstUserLine(eventCtx))
    active = settings
    if (settings.sections.goal) goal = readGoal(facts.goalStoreFile)
    startedAt = now()
    hostUi = context.ui
    // Signals the engine's own todo widget that the sidebar already owns the list.
    process.env.OMO_SIDE_PANEL = "1"
    surface = createPanelHostSurface({
      context,
      source: {
        rows: (width) =>
          buildPanelRows(
            {
              sections: settings.sections,
              collapsedSections,
              facts: sessionTitle === undefined ? facts : { ...facts, sessionName: sessionTitle },
              state: store.state(),
              location: {
                cwd,
                ...(branch === undefined ? {} : { branch }),
                product: `OmO ${OMO_SENPI_VERSION}`,
              },
              ...(startedAt === undefined ? {} : { startedAt }),
              now: now(),
              toolRows: TOOL_VISIBLE_ROWS,
              fileRows: FILE_VISIBLE_ROWS,
              ...(git === undefined ? {} : { git }),
              ...(goal === undefined ? {} : { goal }),
              ...(memory === undefined ? {} : { memory }),
              ...(usage === undefined ? {} : { usage: usage.snapshot() }),
              home: userHomeDir(),
              ...(configuredAgents.length === 0 ? {} : { configuredAgents }),
              ...(mcpServers.length === 0 ? {} : { mcp: mcpServers }),
              ...(skills.length === 0 ? {} : { skills }),
              ...(todos === undefined || todos.total === 0 ? {} : { todos }),
              ...(diagnostics === undefined ? {} : { diagnostics }),
            },
            width,
          ),
      },
      width: (terminalWidth) => resolvePanelWidth(settings.width, terminalWidth),
      minColumns: settings.min_columns,
      logger: ctx.logger,
      clickable: settings.clickable,
      onAction: (action) => {
        void openAction(action).catch((error: unknown) => {
          ctx.logger.debug?.("omo-senpi side panel: row action failed", { error: String(error) })
        })
      },
      ...(options.defer === undefined ? {} : { defer: options.defer }),
      onRegularModeFallback: () => {
        // Claim before notifying: parallel sessions of one install cannot both show it, and a
        // later revisit (a mode switch back to regular) finds the marker and stays silent.
        if (!claimRegularModeNotice(options.regularNoticeStateDir ?? defaultRegularNoticeStateDir())) return
        hostUi?.notify(REGULAR_MODE_NOTICE_MESSAGE, "info")
      },
    })
    // git runs three processes per refresh, so a files section that is off never finds a root.
    gitRoot = settings.sections.files ? locateGit(cwd) : undefined
    if (gitRoot !== undefined && exec === undefined) {
      ctx.logger.debug?.("omo-senpi side panel: host exposes no exec, the files section stays empty")
    }
    // The engine polls subscription usage and keeps one record per account (senpi#3684); the
    // panel only reads it. A host that predates that API has no usage section.
    const getLimits = pi.getSubscriptionLimits
    const onLimits = pi.onSubscriptionLimits
    if (settings.sections.usage && getLimits !== undefined && onLimits !== undefined) {
      usage = createEngineUsageSource({
        limits: {
          get: () => getLimits.call(pi),
          subscribe: (listener) => onLimits.call(pi, () => listener()),
        },
        readCredentials: options.usage?.readCredentials ?? createCredentialReader(),
        now,
        onChange: () => surface?.requestRender(),
      })
    } else if (settings.sections.usage) {
      ctx.logger.debug?.("omo-senpi side panel: host exposes no subscription limits, the usage section stays empty")
    }
    // Resolving an identity probes the memory root, so it happens only for a section that is on.
    if (settings.sections.memory) memoryIdentity = resolveMemory(cwd)
    const kind = surface.mount()
    await Promise.all([refreshChildren(), refreshGit(true), refreshMemory(true)])
    scheduleLiveRefresh()
    ctx.logger.debug?.("omo-senpi side panel mounted", { kind, width: settings.width })
    return undefined
  }

  return {
    sessionStart,
    // Turn boundaries carry fresh usage totals and child state.
    refresh: (eventCtx: unknown): undefined => background(refresh(eventCtx)),
    // A tool start is the only signal that says what the session is doing right now.
    toolStart(payload: unknown, eventCtx: unknown): undefined {
      if (surface === undefined) return undefined
      const call = toolCallFrom(payload, now())
      if (call !== undefined) {
        store.recordTool(call)
        if (DELEGATION_TOOLS.has(call.name)) {
          delegationDepth.value += 1
          scheduleTaskRefresh(eventCtx)
          scheduleLiveRefresh()
        }
      }
      return background(refresh(eventCtx))
    },
    // A tool that mutated the tree is the signal that git has something new to say.
    toolEnd: (): undefined => {
      stopTaskRefresh()
      delegationDepth.value = Math.max(0, delegationDepth.value - 1)
      background(refreshChildren())
      return background(refreshGit(false))
    },
    // Tool activity is per-exchange context: the next user turn starts a fresh list.
    input(): undefined {
      store.clearTools()
      return undefined
    },
    teardown,
    runDiffCommand: (commandCtx) =>
      runDiffCommand({ status: () => git, exec, mounted: () => surface !== undefined }, commandCtx),
  }
}

function toolCallFrom(payload: unknown, at: number): { name: string; detail?: string; at: number } | undefined {
  const record = asRecord(payload)
  if (record === undefined) return undefined
  const name = record["toolName"] ?? record["name"]
  if (typeof name !== "string" || name === "") return undefined
  const detail = toolDetail(record["args"] ?? record["input"])
  return { name, ...(detail === undefined ? {} : { detail }), at }
}

/** One short, recognisable argument: the path or command the call is about. */
function toolDetail(args: unknown): string | undefined {
  const record = asRecord(args)
  if (record === undefined) return undefined
  for (const key of ["file_path", "path", "command", "pattern", "query", "url"]) {
    const value = record[key]
    if (typeof value === "string" && value !== "") return value
  }
  return undefined
}

/**
 * The memory identity this session writes to, resolved exactly the way the memory component
 * resolves it (`resolveAutoIdentity` with `memory.auto_identity` for an auto agent, else
 * `resolveMemoryIdentity`): a column naming a different identity than the one being written to
 * would be worse than no column at all. The resolver is pure apart from a few bounded file reads
 * (legacy directory probes and the git worktree pointers), so it runs once on mount rather than on
 * the refresh path.
 */
function defaultResolveMemory(cwd: string): PanelMemoryIdentity | undefined {
  try {
    const settings = loadSenpiOmoConfig({ cwd }).config.memory
    if (settings?.enabled === false) return undefined
    const identity = isAutoAgentValue(settings?.agent)
      ? resolveAutoIdentity(cwd, process.env, settings?.auto_identity)
      : resolveMemoryIdentity(settings?.agent, cwd, process.env)
    return {
      id: identity.id,
      reflectionDir: identity.paths.reflection,
      recallDir: identity.paths.recall,
      factsQueueDir: identity.paths.factsQueue,
      recallLedgerDir: identity.paths.recallLedger,
      recallPendingDir: identity.paths.recallPending,
    }
  } catch {
    // An unreadable config or an identity that will not resolve means a silent block, never a
    // dead frame - the same contract every other data seam in this component keeps.
    return undefined
  }
}

/**
 * Reads the task engine's own durable records. The store is built once per session and kept,
 * because it caches record parses by mtime - rebuilding it per refresh would re-read every file.
 * The state dir follows `task.state_dir` when the project configures one.
 */
function createRecordReader(): (cwd: string) => Promise<readonly PanelTaskRecord[]> {
  let store: { list: () => { records: readonly PanelTaskRecord[] } } | undefined
  let storeCwd: string | undefined
  return async (cwd) => {
    if (store === undefined || storeCwd !== cwd) {
      // Imported through the task runtime alias, which the build keeps external: a static
      // import would pull the whole task module graph into the extension entry bundle.
      const runtime = await import("#omo-task-runtime")
      const loaded = loadSenpiOmoConfig({ cwd }).config
      store = runtime.createTaskRecordStore({
        project_dir: cwd,
        ...(loaded.task === undefined ? {} : { task: loaded.task }),
      })
      storeCwd = cwd
    }
    return store.list().records
  }
}

/**
 * Reads a child's transcript through the task runtime alias, which the build keeps external, so
 * the entry bundle does not gain the task module graph for one viewer.
 */
function createChildOutputReader(): (cwd: string, taskId: string) => Promise<readonly PanelRow[]> {
  return async (cwd, taskId) => {
    const runtime = await import("#omo-task-runtime")
    const loaded = loadSenpiOmoConfig({ cwd }).config
    const stateDir = runtime.resolveStateDir({
      project_dir: cwd,
      ...(loaded.task === undefined ? {} : { task: loaded.task }),
    })
    const result = runtime.defaultTranscriptReader({ taskId, stateDir })
    // "full" on purpose: a click asks for the whole thing, not the tail a tool call would take.
    const rendered = runtime.renderTranscript(result.entries, { mode: "full", tailLines: 0 })
    return childOutputRows(rendered.text, rendered.truncated)
  }
}

/** The install state dir every omo-native marker lives in; one resolver, so the path has one source. */
function defaultRegularNoticeStateDir(): string {
  return getOmoNativeStateDir(process.env)
}

/** Tools that can create delegated children, including eval's agent() bridge. */
const DELEGATION_TOOLS: ReadonlySet<string> = new Set([
  "task",
  "task_send",
  "workpool",
  "workflow",
  "eval",
  "team_create",
  "team_send",
])
