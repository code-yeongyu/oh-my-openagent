/** @jsxImportSource @opentui/solid */
import { Show, createSignal } from "solid-js"
import { Plugin } from "@opencode/plugin/tui"
import { canonicalAgentDir } from "../kernel/paths.ts"
import {
  listPageArtifacts,
  pagesDirForAgentDir,
  parsePageSpec,
  watchPageArtifacts,
  type PageSpec,
} from "./artifact-store.ts"
import {
  BTW_CLOSE_COMMAND_ID,
  BTW_CLOSE_COMMAND_TITLE,
  BTW_OPEN_COMMAND_ID,
  BTW_OPEN_COMMAND_TITLE,
  BTW_TOGGLE_COMMAND_ID,
  BTW_TOGGLE_COMMAND_TITLE,
  SideFooterStatus,
  boundaryMessageIdOf,
  buildBtwSideCreateBody,
  footerSideLine,
  listSideSessionsForParent,
  parseSideMeta,
  pickerOptionsForSideSessions,
  sessionIDOf,
  sessionTitleOf,
  type BtwSideMeta,
} from "./btw.tsx"
import { AppBottomStatus, PageRoute, SidebarPage } from "./components.tsx"
import { createGlowTracker, detectKeywordGlow, glowBadgeFor, type KeywordGlow } from "./glow.ts"
import {
  LaneBoard,
  LaneFooterStatus,
  OmoLanesPage,
  footerLaneLine,
  laneBoardGroups,
  parseBacklogSnapshots,
  parseLaneSnapshots,
  parseReceiptSnapshots,
  readLiveGuardState,
  readLoopSummary,
  resolveDoriSnapshotDirs,
  type BacklogSnapshot,
  type LaneSnapshot,
  type ReceiptSnapshot,
} from "./lanes.tsx"

export {
  chartToTextLines,
  defaultPagesDir,
  latestPageArtifact,
  listPageArtifacts,
  pagesDirForAgentDir,
  parsePageSpec,
  specToTextLines,
  tableToTextLines,
  watchPageArtifacts,
} from "./artifact-store.ts"
export {
  BTW_CLOSE_COMMAND_ID,
  BTW_CLOSE_COMMAND_TITLE,
  BTW_OPEN_COMMAND_ID,
  BTW_OPEN_COMMAND_TITLE,
  BTW_SIDE_METADATA_KEY,
  BTW_SIDE_METADATA_VERSION,
  BTW_TOGGLE_COMMAND_ID,
  BTW_TOGGLE_COMMAND_TITLE,
  SideFooterStatus,
  boundaryMessageIdOf,
  buildBtwSideCreateBody,
  footerSideLine,
  isSideSession,
  listSideSessionsForParent,
  parseBtwSideMeta,
  parseSideMeta,
  pickerOptionsForSideSessions,
  sessionIDOf,
  sessionTitleOf,
  sessionUpdatedAtOf,
  shortSessionID,
  sideTitleFor,
} from "./btw.tsx"
export type {
  BtwSessionLike,
  BtwSideCreateBody,
  BtwTuiCreateBody,
  BtwSideMeta,
  BtwSideMetadata,
  BuildBtwSideCreateBodyInput,
  SideFooterStatusProps,
  SidePickerOption,
} from "./btw.tsx"
export { AppBottomStatus, PageRoute, SidebarPage } from "./components.tsx"
export {
  HermesApprovalPrompt,
  HermesClarifyPrompt,
  HermesCronJobsView,
  HermesFooterStatus,
  HermesGatewayStatus,
  HermesModelPicker,
  HermesQueuedMessages,
  HermesSessionList,
  HermesSkillsBrowser,
  HermesSlashCatalog,
  HermesToolCallBlock,
  HermesTranscript,
} from "./hermes-widgets.tsx"
export type { PageChartSpec, PageSpec, PageTableSpec } from "./artifact-store.ts"
export {
  LaneBoard,
  LaneFooterStatus,
  OmoLanesPage,
  deriveGuardState,
  footerLaneLine,
  formatLoopAge,
  laneBoardCountLines,
  laneBoardCounts,
  laneBoardCountsForLanes,
  laneBoardDrift,
  laneBoardGroupForStatus,
  laneBoardGroups,
  laneBoardLines,
  lanePageLines,
  parseBacklogSnapshot,
  parseBacklogSnapshots,
  parseGuardState,
  parseLaneSnapshot,
  parseLaneSnapshots,
  parseLoopRunSummary,
  parseReceiptSnapshot,
  parseReceiptSnapshots,
  readDoriSnapshots,
  readGuardState,
  readLiveGuardState,
  readLoopSummary,
  resolveDoriSnapshotDirs,
  resolveDoriSnapshotRoots,
} from "./lanes.tsx"
export type {
  BacklogSnapshot,
  DeriveGuardStateInput,
  DoriSnapshotDirs,
  DoriSnapshots,
  FooterGuardProbes,
  FooterGuardThresholds,
  FooterLaneLineInput,
  LaneBoardCounts,
  LaneBoardGroupName,
  LaneBoardGroups,
  LaneBoardLineOptions,
  LaneRecordLike,
  LaneSnapshot,
  LoopRunSummaryOptions,
  ReceiptSnapshot,
  ResolveDoriSnapshotDirsOptions,
} from "./lanes.tsx"

// Structural (minimal) view of the host TuiPluginApi. Only the surfaces this
// widget uses are declared, every one is accessed through optional chaining
// inside try/catch, and setup must never throw into the host TUI.

export interface TuiSlotPluginLike {
  slots: Record<string, (ctx?: unknown, props?: unknown) => unknown>
}

export interface TuiRouteDefinitionLike {
  name: string
  render: (input?: { params?: Record<string, unknown> }) => unknown
}

export interface TuiCommandLike {
  title: string
  value: string
  description?: string
  category?: string
  onSelect?: () => void | Promise<void>
  [key: string]: unknown
}

export interface TuiPluginApiLike {
  ui?: {
    Prompt?: unknown
    [key: string]: unknown
  }
  slots?: {
    register: (plugin: TuiSlotPluginLike) => unknown
  }
  route?: {
    register: (routes: TuiRouteDefinitionLike[]) => unknown
    navigate?: (name: string, params?: Record<string, unknown>) => void
    current?: unknown
  }
  command?: {
    register: (cb: () => TuiCommandLike[]) => unknown
  }
  keymap?: {
    registerLayer?: (layer: Record<string, unknown>) => unknown
    dispatchCommand?: (name: string) => unknown
  }
  lifecycle?: {
    onDispose: (fn: () => void | Promise<void>) => unknown
    signal?: AbortSignal
  }
  [key: string]: unknown
}

export interface RegisterTuiWidgetOptions {
  pagesDir?: string
  agentDir?: string
  /** Dori snapshot root (<dataDir>/dori). Wins over dataDir/agentDir/pagesDir. */
  doriDir?: string
  /** Kernel dataDir; the dori root resolves to <dataDir>/dori. */
  dataDir?: string
  /**
   * Environment for kernel path resolution (agent-dir trio and XDG) used
   * by the dori candidate roots. Defaults to process.env in the host
   * process. The pages artifact directory is unaffected by env.
   */
  env?: NodeJS.ProcessEnv
  debounceMs?: number
  initialSpecs?: PageSpec[]
}

export interface TuiWidgetHandle {
  pagesDir: string
  latest(): PageSpec | null
  specs(): PageSpec[]
  /** Resolved dori snapshot root the lane surfaces read from. */
  doriDir?: string
  /** Current lane snapshots, read tolerantly on each call. */
  laneSnapshots?: () => LaneSnapshot[]
  close(): void
  dispose(): void
}

export const TUI_PLUGIN_ID = "omo-opencode-port-tui"
export const TUI_ROUTE_NAME = "omo-page"
export const TUI_LANES_ROUTE_NAME = "omo-lanes"
export const TUI_COMMAND_TITLE = "OMO: open page"
export const TUI_COMMAND_VALUE = "omo.open-page"
export const TUI_LANES_COMMAND_TITLE = "OMO: open lanes"
export const TUI_LANES_COMMAND_VALUE = "omo.open-lanes"
export const TUI_PANEL_NAME = "omo.page"
export const TUI_LANES_PANEL_NAME = "omo.lanes"

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export function resolvePagesDir(options?: RegisterTuiWidgetOptions): string {
  if (options?.pagesDir) return options.pagesDir
  if (options?.agentDir) return pagesDirForAgentDir(options.agentDir)
  try {
    return pagesDirForAgentDir(canonicalAgentDir())
  } catch {
    return pagesDirForAgentDir(canonicalAgentDir({}))
  }
}

export function resolveRouteSpec(
  specs: PageSpec[],
  params?: Record<string, unknown> | null,
  latest?: PageSpec | null,
): PageSpec | null {
  const record = isRecord(params) ? params : {}
  const direct = record.spec
  if (isRecord(direct)) {
    const parsed = parsePageSpec(direct)
    if (parsed) return parsed
  }
  const wantedId =
    typeof record.id === "string"
      ? record.id
      : typeof record.pageId === "string"
        ? record.pageId
        : undefined
  if (wantedId) {
    return specs.find((spec) => spec.id === wantedId) ?? null
  }
  return specs[0] ?? latest ?? null
}

interface LaneSnapshotReaders {
  dirs: ReturnType<typeof resolveDoriSnapshotDirs>
  lanes: () => LaneSnapshot[]
  backlog: () => BacklogSnapshot[]
  receipts: () => ReceiptSnapshot[]
  guardState: () => string | undefined
  loopSummary: () => string | undefined
  footerLine: () => string
}

// Tolerant read-on-render snapshot access for the lane surfaces. The pages
// watcher remains the only watcher (no timers or fs watchers for lane
// state); lane files, the duty stop marker, the live guard probes, and the
// newest loop run record are re-read when the host re-renders a slot, and
// every failure degrades to an empty snapshot. The footer line derives
// from these same readers, so any board repaint also refreshes it. Readers
// consult the candidate roots in order with per-family fallback (see
// resolveDoriSnapshotRoots in lanes.tsx), re-resolving on every read so a
// family appearing under the new root after setup is picked up.
function createLaneSnapshotReaders(options: RegisterTuiWidgetOptions): LaneSnapshotReaders {
  let dirs: ReturnType<typeof resolveDoriSnapshotDirs>
  try {
    dirs = resolveDoriSnapshotDirs(options)
  } catch {
    dirs = resolveDoriSnapshotDirs({})
  }
  const roots = dirs.roots.length > 0 ? dirs.roots : [dirs.root]
  const lanes = (): LaneSnapshot[] => {
    try {
      return parseLaneSnapshots(roots)
    } catch {
      return []
    }
  }
  const backlog = (): BacklogSnapshot[] => {
    try {
      return parseBacklogSnapshots(roots)
    } catch {
      return []
    }
  }
  const receipts = (): ReceiptSnapshot[] => {
    try {
      return parseReceiptSnapshots(roots)
    } catch {
      return []
    }
  }
  const guardState = (): string | undefined => {
    try {
      return readLiveGuardState(roots)
    } catch {
      return undefined
    }
  }
  const loopSummary = (): string | undefined => {
    try {
      return readLoopSummary(roots)
    } catch {
      return undefined
    }
  }
  const footerLine = (): string => {
    try {
      return footerLaneLine({ needsYou: laneBoardGroups(lanes()).needsYou.length, guardState: guardState(), loopSummary: loopSummary() })
    } catch {
      return ""
    }
  }
  return { dirs, lanes, backlog, receipts, guardState, loopSummary, footerLine }
}

export function registerTuiWidget(apiInput: unknown, options: RegisterTuiWidgetOptions = {}): TuiWidgetHandle {
  const api: TuiPluginApiLike = isRecord(apiInput) ? (apiInput as TuiPluginApiLike) : {}
  const pagesDir = resolvePagesDir(options)
  const laneReaders = createLaneSnapshotReaders(options)

  let currentSpecs: PageSpec[] = []
  try {
    currentSpecs = options.initialSpecs ? [...options.initialSpecs] : listPageArtifacts(pagesDir)
  } catch {
    currentSpecs = []
  }
  let latestValue: PageSpec | null = currentSpecs[0] ?? null

  let signalGet: (() => PageSpec | null) | undefined
  let signalSet: ((spec: PageSpec | null) => void) | undefined
  try {
    const [get, set] = createSignal<PageSpec | null>(latestValue)
    signalGet = get
    signalSet = (spec) => {
      set(spec)
    }
  } catch {
    signalGet = undefined
    signalSet = undefined
  }

  const getLatest = (): PageSpec | null => {
    if (signalGet) {
      try {
        return signalGet()
      } catch {
        return latestValue
      }
    }
    return latestValue
  }
  const setLatest = (spec: PageSpec | null): void => {
    latestValue = spec
    try {
      signalSet?.(spec)
    } catch {
      // Plain-value fallback above still serves non-reactive renderers.
    }
  }

  // Board version signal, read by the sidebar and footer slots below so a
  // pages-watcher change repaints the lane board and the footer line (and
  // therefore re-reads lane, guard, and loop state) through one bump.
  let sidebarVersion = 0
  let signalGetVersion: (() => number) | undefined
  let signalSetVersion: ((v: number) => void) | undefined
  try {
    const [getV, setV] = createSignal(0)
    signalGetVersion = getV
    signalSetVersion = setV
  } catch {
    signalGetVersion = undefined
    signalSetVersion = undefined
  }
  const bumpSidebar = (): void => {
    sidebarVersion++
    try {
      signalSetVersion?.(sidebarVersion)
    } catch {
      // Plain-value fallback above still serves non-reactive renderers.
    }
  }

  let watcher: { close(): void } | undefined
  try {
    watcher = watchPageArtifacts(
      pagesDir,
      (specs) => {
        currentSpecs = specs
        setLatest(specs[0] ?? null)
        bumpSidebar()
      },
      options.debounceMs !== undefined ? { debounceMs: options.debounceMs } : undefined,
    )
  } catch {
    watcher = undefined
  }



  let closed = false
  const handle: TuiWidgetHandle = {
    pagesDir,
    latest: () => getLatest(),
    specs: () => [...currentSpecs],
    doriDir: laneReaders.dirs.root,
    laneSnapshots: () => laneReaders.lanes(),
    close(): void {
      if (closed) return
      closed = true
      try {
        watcher?.close()
      } catch {
        // Watcher already closed.
      }
      watcher = undefined
    },
    dispose(): void {
      handle.close()
    },
  }

  try {
    if (typeof api.slots?.register === "function") {
      api.slots.register({
        slots: {
          sidebar_content: (_ctx?: unknown, _props?: unknown) => {
            void signalGetVersion?.()
            return (
              <box flexDirection="column">
                <LaneBoard lanes={laneReaders.lanes()} />
                <SidebarPage spec={getLatest()} />
              </box>
            )
          },
          app_bottom: (_ctx?: unknown, _props?: unknown) => {
            void signalGetVersion?.()
            const base = <AppBottomStatus title={getLatest()?.title ?? null} />
            const line = laneReaders.footerLine()
            if (!line) return base
            return (
              <box flexDirection="column">
                {base}
                <LaneFooterStatus line={line} />
              </box>
            )
          },
        },
      })
    }
  } catch {
    // Slot registration is best-effort; the route below still works.
  }

  // The omo-lanes route and palette command register on the V2 path in
  // registerTuiWidgetV2 below (the documented Plugin.define setup entry);
  // this legacy fallback keeps its single omo-page route and command.
  // BTW side commands are V2-only for the same reason: the legacy route
  // and command arrays are pinned by test/tui-widget.test.ts, and V2 has
  // the ctx.client / ctx.data / dialog surfaces the flow needs.
  try {
    if (typeof api.route?.register === "function") {
      api.route.register([
        {
          name: TUI_ROUTE_NAME,
          render: (input?: { params?: Record<string, unknown> }) => {
            const params = isRecord(input?.params) ? input.params : isRecord(input) ? (input as Record<string, unknown>) : {}
            const spec = resolveRouteSpec(currentSpecs, params, getLatest())
            return <PageRoute spec={spec} />
          },
        },
      ])
    }
  } catch {
    // Route registration is best-effort.
  }

  try {
    if (typeof api.command?.register === "function") {
      api.command.register(() => [
        {
          title: TUI_COMMAND_TITLE,
          value: TUI_COMMAND_VALUE,
          description: "Open latest OMO page",
          category: "OMO",
          onSelect: () => {
            try {
              api.route?.navigate?.(TUI_ROUTE_NAME)
            } catch {
              // Navigation is best-effort.
            }
          },
        },
      ])
    }
  } catch {
    // Legacy command API is optional (deprecated in favour of keymap layers).
  }

  // Modern path (2.5.1): palette commands come from keymap layers. Register
  // the open-page command + a ctrl+o binding; guarded like everything else.
  try {
    // registerLayer surfaces are probed defensively above/below; failures stay silent by design
    if (typeof api.keymap?.registerLayer === "function") {
      const layerResult = api.keymap.registerLayer({
        commands: [
          {
            name: TUI_COMMAND_VALUE,
            title: TUI_COMMAND_TITLE,
            description: "Open latest OMO page",
            run: () => {
              try {
                api.route?.navigate?.(TUI_ROUTE_NAME)
              } catch {
                // Navigation is best-effort.
              }
            },
          },
        ],
        bindings: [{ key: "ctrl+o", cmd: TUI_COMMAND_VALUE }],
      })
      void layerResult
    }
  } catch (err) {
    void err
  }

  try {
    if (typeof api.lifecycle?.onDispose === "function") {
      api.lifecycle.onDispose(() => {
        handle.close()
      })
    }
  } catch {
    // Handle remains closable by the caller.
  }

  return handle
}


// --- V2 documented API (docs/build/plugins/cli, @opencode/plugin@2.5.1) ---
// setup(ctx): ui.slot claims, ui.router pages, ui.panel session panel,
// keymap.layer reactive commands. Legacy slots/route/command registration
// in registerTuiWidget above remains as the v1-host fallback path.

export interface TuiV2ContextLike {
  ui?: {
    Prompt?: unknown
    slot?: (claim: Record<string, unknown>) => unknown
    router?: {
      register?: (page: { name: string; render: (input: { data?: Record<string, unknown> }) => unknown }) => unknown
      navigate?: (destination: unknown) => void
      current?: () => unknown
    }
    panel?: {
      open?: (name: string, options?: { presentation?: string }) => boolean
      close?: () => void
      current?: () => unknown
    }
    toast?: { show?: (input: Record<string, unknown>) => void }
    dialog?: { select?: (options: Record<string, unknown>) => Promise<unknown> }
  }
  // BTW side flow surfaces (structural, all guarded at call sites):
  // ctx.client.session.{create,get,list,remove} per @opencode/client
  // SessionCreateInput/Session{Get,List,Remove}Input, plus the synchronous
  // ctx.data.session.{get,list} and ctx.data.session.message.list caches.
  // A root ctx.session domain, when a host exposes one, is a fallback.
  client?: { session?: Record<string, unknown> }
  data?: { session?: Record<string, unknown> }
  session?: Record<string, unknown>
  keymap?: {
    layer?: (factory: () => Record<string, unknown>) => unknown
    dispatch?: (id: string, input?: string) => unknown
  }
  lifecycle?: { onDispose?: (fn: () => void | Promise<void>) => unknown }
  [key: string]: unknown
}

/** Pure close-state predicate (reactivity lives in the version signal). */
export function sidebarClosedFor(closed: ReadonlySet<string>, sessionID: string): boolean {
  return sessionID.length > 0 && closed.has(sessionID)
}

export function registerTuiWidgetV2(ctxInput: unknown, options: RegisterTuiWidgetOptions = {}): TuiWidgetHandle {
  const ctx: TuiV2ContextLike = isRecord(ctxInput) ? (ctxInput as TuiV2ContextLike) : {}
  const pagesDir = resolvePagesDir(options)
  const laneReaders = createLaneSnapshotReaders(options)
  let currentSpecs: PageSpec[] = []
  try {
    currentSpecs = options.initialSpecs ? [...options.initialSpecs] : listPageArtifacts(pagesDir)
  } catch {
    currentSpecs = []
  }
  let latestValue: PageSpec | null = currentSpecs[0] ?? null
  let signalGet: (() => PageSpec | null) | undefined
  let signalSet: ((spec: PageSpec | null) => void) | undefined
  try {
    const [get, set] = createSignal<PageSpec | null>(latestValue)
    signalGet = get
    signalSet = (spec) => { set(spec) }
  } catch {
    signalGet = undefined
    signalSet = undefined
  }
  const getLatest = (): PageSpec | null => {
    if (signalGet) {
      try { return signalGet() } catch { return latestValue }
    }
    return latestValue
  }
  let watcher: { close(): void } | undefined
  try {
    watcher = watchPageArtifacts(pagesDir, (specs) => {
      currentSpecs = specs
      latestValue = specs[0] ?? null
      try { signalSet?.(latestValue) } catch { /* plain-value fallback */ }
      // Same bump the sidebar board reads: a pages change repaints the
      // board and the footer line together, re-reading lane, guard, and
      // loop state. bumpSidebar is declared below; this callback only
      // runs on a later watcher event, after registration completes.
      try { bumpSidebar() } catch { /* plain-value fallback */ }
    }, options.debounceMs !== undefined ? { debounceMs: options.debounceMs } : undefined)
  } catch {
    watcher = undefined
  }
const glowTracker = createGlowTracker()
  const glowForSession = (sessionID: string): KeywordGlow | null => {
    if (!sessionID) return null
    try {
      const data = (ctx as unknown as Record<string, unknown>)["data"]
      const sessions = isRecord(data) ? data["session"] : undefined
      const messages = isRecord(sessions) && isRecord(sessions["message"]) && typeof sessions["message"]["list"] === "function"
        ? (sessions["message"]["list"] as (id: string) => unknown)(sessionID)
        : undefined
      if (!Array.isArray(messages)) return null
      for (let i = messages.length - 1; i >= 0; i--) {
        const msg = messages[i]
        if (!isRecord(msg)) continue
        const role = typeof msg["role"] === "string" ? msg["role"] : typeof msg["type"] === "string" ? msg["type"] : isRecord(msg["info"]) && typeof msg["info"]["role"] === "string" ? msg["info"]["role"] : ""
        const parts = Array.isArray(msg["parts"]) ? msg["parts"] : []
        const text = typeof msg["text"] === "string" && msg["text"].length > 0
          ? msg["text"]
          : parts.map((part) => (isRecord(part) && typeof part["text"] === "string" ? part["text"] : "")).join("\n")
        if (role === "user" && text) {
          const glow = detectKeywordGlow(text)
          if (glow) { try { glowTracker.observeText(text) } catch { /* guarded */ } }
          return glow
        }
      }
    } catch { return null }
    return null
  }

  // BTW side flow (palette-first MVP; see src/tui/btw.tsx). Every ctx API
  // use below is guarded: an absent surface degrades to a toast or a no-op,
  // mirroring the glow guards above. Deletion happens only in the explicit
  // close command; navigating away from a side retains it. V2 has no
  // session_prompt takeover, so navigation replaces the legacy prompt flow.
  const sideMetaCache = new Map<string, BtwSideMeta>()
  const rememberSideSession = (sessionLike: unknown): BtwSideMeta | undefined => {
    const meta = parseSideMeta(sessionLike)
    const id = sessionIDOf(sessionLike)
    if (id && meta) sideMetaCache.set(id, meta)
    return meta
  }
  const showBtwToast = (message: string, variant: "info" | "success" | "warning" | "error" = "info"): void => {
    try { ctx.ui?.toast?.show?.({ message, variant }) } catch { /* toast unavailable */ }
  }
  const lookupFn = (root: unknown, path: string[]): { owner: Record<string, unknown>; fn: (...args: unknown[]) => unknown } | undefined => {
    let owner: unknown = root
    for (let index = 0; index < path.length - 1; index++) {
      if (!isRecord(owner)) return undefined
      owner = owner[path[index] ?? ""]
    }
    if (!isRecord(owner)) return undefined
    const fn: unknown = owner[path[path.length - 1] ?? ""]
    return typeof fn === "function" ? { owner, fn: fn as (...args: unknown[]) => unknown } : undefined
  }
  const unwrapSessionValue = (value: unknown): unknown => {
    if (isRecord(value)) {
      if (isRecord(value["data"]) && (sessionIDOf(value["data"]).length > 0 || parseSideMeta(value["data"]))) return value["data"]
      if (isRecord(value["info"]) && sessionIDOf(value["info"]).length > 0) return value["info"]
    }
    return value
  }
  const unwrapListValue = (value: unknown): unknown[] | undefined => {
    if (Array.isArray(value)) return value
    if (isRecord(value)) {
      if (Array.isArray(value["data"])) return value["data"]
      if (Array.isArray(value["sessions"])) return value["sessions"]
      if (Array.isArray(value["items"])) return value["items"]
    }
    return undefined
  }
  interface DomainAttempt { attempted: boolean; ok: boolean; value?: unknown }
  const tryDomainCall = async (domain: unknown, path: string[], args: unknown[]): Promise<DomainAttempt> => {
    const found = lookupFn(domain, path)
    if (!found) return { attempted: false, ok: false }
    try {
      return { attempted: true, ok: true, value: await Reflect.apply(found.fn, found.owner, args) }
    } catch {
      return { attempted: true, ok: false }
    }
  }
  const resolveSessionLike = async (sessionID: string): Promise<unknown> => {
    if (!sessionID) return undefined
    const attempts: Array<{ domain: unknown; path: string[]; args: unknown[] }> = [
      { domain: ctx.data?.session, path: ["get"], args: [sessionID] },
      { domain: ctx.client?.session, path: ["get"], args: [{ sessionID }] },
      { domain: ctx.session, path: ["get"], args: [{ sessionID }] },
    ]
    for (const attempt of attempts) {
      const result = await tryDomainCall(attempt.domain, attempt.path, attempt.args)
      if (result.ok && result.value !== undefined && result.value !== null) {
        const session = unwrapSessionValue(result.value)
        rememberSideSession(session)
        return session
      }
    }
    return undefined
  }
  const listAllSessions = async (): Promise<unknown[]> => {
    const attempts: Array<{ domain: unknown; path: string[]; args: unknown[] }> = [
      { domain: ctx.client?.session, path: ["list"], args: [{}] },
      { domain: ctx.session, path: ["list"], args: [{}] },
      { domain: ctx.data?.session, path: ["list"], args: [] },
    ]
    for (const attempt of attempts) {
      const result = await tryDomainCall(attempt.domain, attempt.path, attempt.args)
      if (result.ok) {
        const list = unwrapListValue(result.value)
        if (list) {
          for (const entry of list) rememberSideSession(entry)
          return list
        }
      }
    }
    return []
  }
  const getMessagesForSession = async (sessionID: string): Promise<unknown[]> => {
    const attempts: Array<{ domain: unknown; path: string[]; args: unknown[] }> = [
      { domain: ctx.data?.session, path: ["message", "list"], args: [sessionID] },
      { domain: ctx.client?.session, path: ["context"], args: [{ sessionID }] },
      { domain: ctx.session, path: ["context"], args: [{ sessionID }] },
    ]
    for (const attempt of attempts) {
      const result = await tryDomainCall(attempt.domain, attempt.path, attempt.args)
      if (result.ok) {
        const list = unwrapListValue(result.value)
        if (list) return list
      }
    }
    return []
  }
  const createSideSession = async (body: Record<string, unknown>): Promise<unknown> => {
    const domains: unknown[] = [ctx.client?.session, ctx.session, ctx.data?.session]
    for (const domain of domains) {
      const result = await tryDomainCall(domain, ["create"], [body])
      if (result.ok) {
        const session = unwrapSessionValue(result.value)
        rememberSideSession(session)
        return session
      }
    }
    return undefined
  }
  const removeSideSession = async (sessionID: string): Promise<{ attempted: boolean; ok: boolean }> => {
    await tryDomainCall(ctx.client?.session, ["interrupt"], [{ sessionID }])
    await tryDomainCall(ctx.session, ["interrupt"], [{ sessionID }])
    let attempted = false
    const domains: unknown[] = [ctx.client?.session, ctx.session, ctx.data?.session]
    for (const domain of domains) {
      const found = lookupFn(domain, ["remove"])
      if (!found) continue
      attempted = true
      for (const args of [[{ sessionID }], [sessionID]] as unknown[][]) {
        try {
          await Reflect.apply(found.fn, found.owner, args)
          return { attempted: true, ok: true }
        } catch {
          // Try the next argument shape, then the next domain.
        }
      }
    }
    return { attempted, ok: false }
  }
  const currentRouteSessionID = (): string => {
    try {
      const route: unknown = ctx.ui?.router?.current?.()
      if (isRecord(route)) {
        if (route["type"] === "session") {
          const sid = typeof route["sessionID"] === "string" ? route["sessionID"] : typeof route["id"] === "string" ? route["id"] : ""
          if (sid) return sid
        }
        if (typeof route["type"] === "string") return ""
      }
    } catch { /* router probe best-effort */ }
    return lastSidebarSessionID
  }
  const navigateToSession = (sessionID: string): void => {
    if (!sessionID) return
    try { ctx.ui?.router?.navigate?.({ type: "session", sessionID }) } catch { /* best-effort */ }
  }
  const metaForSessionID = async (sessionID: string): Promise<BtwSideMeta | undefined> => {
    if (!sessionID) return undefined
    const cached = sideMetaCache.get(sessionID)
    if (cached) return cached
    const session = await resolveSessionLike(sessionID)
    return parseSideMeta(session) ?? sideMetaCache.get(sessionID)
  }
  const sideFooterLineFor = (sessionID: string): string => {
    if (!sessionID) return ""
    try {
      let meta: BtwSideMeta | undefined = sideMetaCache.get(sessionID)
      if (!meta) {
        const found = lookupFn(ctx.data?.session, ["get"])
        if (found) {
          const value: unknown = Reflect.apply(found.fn, found.owner, [sessionID])
          const thenable = (isRecord(value) || typeof value === "function") && typeof (value as Record<string, unknown>)["then"] === "function"
          if (thenable) {
            void Promise.resolve(value).catch(() => undefined)
          } else {
            meta = rememberSideSession(unwrapSessionValue(value))
          }
        }
      }
      return footerSideLine(meta)
    } catch {
      return ""
    }
  }
  const openSideSession = async (): Promise<void> => {
    try {
      const currentID = currentRouteSessionID()
      if (!currentID) {
        showBtwToast("OMO side: open a session first", "warning")
        return
      }
      const currentSession = await resolveSessionLike(currentID)
      const currentMeta = parseSideMeta(currentSession) ?? sideMetaCache.get(currentID)
      if (currentMeta) {
        navigateToSession(currentMeta.parent_session_id)
        return
      }
      const messages = await getMessagesForSession(currentID)
      const record = isRecord(currentSession) ? currentSession : {}
      const body = buildBtwSideCreateBody({
        parentSessionID: currentID,
        boundaryMessageID: boundaryMessageIdOf(messages),
        parentTitle: sessionTitleOf(currentSession),
        agent: record["agent"],
        model: record["model"],
      })
      const created = await createSideSession(body as unknown as Record<string, unknown>)
      const newID = sessionIDOf(created)
      if (!newID) {
        showBtwToast("OMO side: could not create a side session", "error")
        return
      }
      navigateToSession(newID)
    } catch {
      showBtwToast("OMO side: could not create a side session", "error")
    }
  }
  const openSidePicker = async (): Promise<void> => {
    try {
      const currentID = currentRouteSessionID()
      let parentID = currentID
      if (currentID) {
        const meta = await metaForSessionID(currentID)
        if (meta) parentID = meta.parent_session_id
      }
      if (!parentID) {
        showBtwToast("no side sessions for this session", "warning")
        return
      }
      const sessions = await listAllSessions()
      const sides = listSideSessionsForParent<unknown>(sessions, parentID)
      if (sides.length === 0) {
        showBtwToast("no side sessions for this session", "warning")
        return
      }
      const found = lookupFn(ctx.ui?.dialog, ["select"])
      if (!found) {
        showBtwToast("OMO side: picker unavailable on this host", "warning")
        return
      }
      const options = pickerOptionsForSideSessions(sides, parentID)
      const selected: unknown = await Reflect.apply(found.fn, found.owner, [{ title: "OMO side sessions", options }])
      if (typeof selected === "string" && selected.length > 0) navigateToSession(selected)
    } catch {
      showBtwToast("OMO side: picker unavailable on this host", "warning")
    }
  }
  const closeSideSession = async (): Promise<void> => {
    try {
      const currentID = currentRouteSessionID()
      if (!currentID) {
        showBtwToast("OMO side: open a side session first", "warning")
        return
      }
      const meta = await metaForSessionID(currentID)
      if (!meta) {
        showBtwToast("OMO side: current session is not a side session", "warning")
        return
      }
      const result = await removeSideSession(currentID)
      if (result.attempted && !result.ok) {
        showBtwToast("OMO side: could not close side session", "error")
        return
      }
      if (!result.attempted) {
        showBtwToast("OMO side: remove unavailable on this host", "warning")
      }
      navigateToSession(meta.parent_session_id)
    } catch {
      showBtwToast("OMO side: could not close side session", "error")
    }
  }

  let closed = false
  const handle: TuiWidgetHandle = {
    pagesDir,
    latest: () => getLatest(),
    specs: () => [...currentSpecs],
    doriDir: laneReaders.dirs.root,
    laneSnapshots: () => laneReaders.lanes(),
    close(): void {
      if (closed) return
      closed = true
      try { glowTracker.dispose() } catch { /* already disposed */ }
      try { watcher?.close() } catch { /* already closed */ }
      watcher = undefined
    },
    dispose(): void { handle.close() },
  }
  const openPage = (): void => {
    try {
      const opened = ctx.ui?.panel?.open?.(TUI_PANEL_NAME)
      if (!opened) ctx.ui?.router?.navigate?.({ type: "plugin", name: TUI_ROUTE_NAME, data: {} })
    } catch {
      try { ctx.ui?.router?.navigate?.({ type: "plugin", name: TUI_ROUTE_NAME, data: {} }) } catch { /* best-effort */ }
    }
  }
  const openLanesPage = (): void => {
    try {
      const opened = ctx.ui?.panel?.open?.(TUI_LANES_PANEL_NAME)
      if (!opened) ctx.ui?.router?.navigate?.({ type: "plugin", name: TUI_LANES_ROUTE_NAME, data: {} })
    } catch {
      try { ctx.ui?.router?.navigate?.({ type: "plugin", name: TUI_LANES_ROUTE_NAME, data: {} }) } catch { /* best-effort */ }
    }
  }
  const closePage = (): void => {
    try {
      const panelRaw: unknown = ctx.ui?.panel?.current?.()
      const panel = isRecord(panelRaw) ? panelRaw : undefined
      const sid = (panel && typeof panel["sessionID"] === "string" ? panel["sessionID"] : "") || lastSidebarSessionID
      if (sid) { closedSessions.add(sid); bumpSidebar() }
    } catch { /* panel probe best-effort */ }
    try { ctx.ui?.panel?.close?.() } catch { /* best-effort */ }
    try {
      const cur = ctx.ui?.router?.current?.() as unknown
      if (isRecord(cur) && cur["type"] === "plugin" && (cur["name"] === TUI_ROUTE_NAME || cur["name"] === TUI_LANES_ROUTE_NAME)) {
        const sid = lastSidebarSessionID
        ctx.ui?.router?.navigate?.(sid ? { type: "session", sessionID: sid } : { type: "home" })
      }
    } catch { /* best-effort */ }
  }
  const closedSessions = new Set<string>()
  let sidebarVersion = 0
  const bumpSidebar = (): void => {
    sidebarVersion++
    try { signalSetVersion?.(sidebarVersion) } catch { /* plain-value fallback */ }
  }
  let signalGetVersion: (() => number) | undefined
  let signalSetVersion: ((v: number) => void) | undefined
  try {
    const [getV, setV] = createSignal(0)
    signalGetVersion = getV
    signalSetVersion = setV
  } catch {
    signalGetVersion = undefined
    signalSetVersion = undefined
  }
  let lastSidebarSessionID = ""
  try {
    ctx.ui?.slot?.({
      append: "sidebar.content",
      render: (input: unknown) => {
        const sessionID = isRecord(input) && typeof input["sessionID"] === "string" ? input["sessionID"] : ""
        if (sessionID) lastSidebarSessionID = sessionID
        void signalGetVersion?.()
        if (sessionID && sidebarClosedFor(closedSessions, sessionID)) return <Show when={false}><SidebarPage spec={null} /></Show>
        return (
          <box flexDirection="column">
            <LaneBoard lanes={laneReaders.lanes()} />
            <SidebarPage
              spec={getLatest()}
              glow={glowForSession(sessionID)}
              onClose={() => {
                const target = lastSidebarSessionID || sessionID
                if (target) { closedSessions.add(target); bumpSidebar() }
              }}
            />
          </box>
        )
      },
    })
  } catch { /* slot unavailable */ }
  const renderFooterStatus = (sid: string) => {
    // Track the same sidebar version signal as the board render above, so
    // the pages watcher bump (and close-page bump) repaints this footer
    // line too and re-reads lane, guard, and loop state via footerLine().
    void signalGetVersion?.()
    const base = <AppBottomStatus title={getLatest()?.title ?? null} glow={glowForSession(sid) ?? glowTracker.get()} />
    const line = laneReaders.footerLine()
    const sideLine = sideFooterLineFor(sid)
    if (!line && !sideLine) return base
    return (
      <box flexDirection="column">
        {base}
        {line ? <LaneFooterStatus line={line} /> : null}
        {sideLine ? <SideFooterStatus line={sideLine} /> : null}
      </box>
    )
  }
  try {
    ctx.ui?.slot?.({
      append: "home.footer.status",
      render: (_input: unknown) => renderFooterStatus(lastSidebarSessionID),
    })
  try {
    ctx.ui?.slot?.({
      append: "prompt.footer.status",
      render: (input: unknown) => {
        const sid = isRecord(input) && typeof input["sessionID"] === "string" ? input["sessionID"] : lastSidebarSessionID
        if (sid) lastSidebarSessionID = sid
        return renderFooterStatus(sid)
      },
    })
  } catch { /* slot unavailable */ }
  } catch { /* slot unavailable */ }
  try {
    ctx.ui?.slot?.({
      append: "session.composer.top",
      render: (input: unknown) => {
        const sid = isRecord(input) && typeof input["sessionID"] === "string" ? input["sessionID"] : lastSidebarSessionID
        if (sid) lastSidebarSessionID = sid
        const glow = glowForSession(sid) ?? glowTracker.get()
        if (!glow) return <Show when={false}><text> </text></Show>
        return <text fg={glow.color}>{`▶ ${glowBadgeFor(glow.label)} active`}</text>
      },
    })
  } catch { /* composer slot unavailable */ }
  try {
    ctx.ui?.slot?.({
      append: "session.panel",
      render: (panel: unknown) => {
        const name = isRecord(panel) ? panel["name"] : undefined
        const isLanes = name === TUI_LANES_PANEL_NAME
        return (
          <Show when={name === TUI_PANEL_NAME || isLanes}>
            {isLanes ? (
              <OmoLanesPage lanes={laneReaders.lanes()} backlog={laneReaders.backlog()} receipts={laneReaders.receipts()} onClose={closePage} />
            ) : (
              <PageRoute spec={resolveRouteSpec(currentSpecs, {}, getLatest())} onClose={closePage} />
            )}
          </Show>
        )
      },
    })
  } catch { /* panel slot unavailable */ }
  try {
    ctx.ui?.router?.register?.({
      name: TUI_ROUTE_NAME,
      render: (input: { data?: Record<string, unknown> }) => (
        <PageRoute spec={resolveRouteSpec(currentSpecs, input?.data ?? {}, getLatest())} onClose={closePage} />
      ),
    })
  } catch { /* router unavailable */ }
  try {
    ctx.ui?.router?.register?.({
      name: TUI_LANES_ROUTE_NAME,
      render: (_input: { data?: Record<string, unknown> }) => (
        <OmoLanesPage lanes={laneReaders.lanes()} backlog={laneReaders.backlog()} receipts={laneReaders.receipts()} onClose={closePage} />
      ),
    })
  } catch { /* router unavailable */ }
  try {
    ctx.keymap?.layer?.(() => ({
      mode: "global",
      priority: 10,
      commands: [
        {
          id: TUI_COMMAND_VALUE,
          title: TUI_COMMAND_TITLE,
          group: "OMO",
          description: "Open latest OMO page",
          palette: true,
          slash: { name: "omo-page" },
          run: () => { openPage() },
        },
        {
          id: "omo.close-page",
          title: "OMO: close page widget",
          group: "OMO",
          description: "Hide the OMO page sidebar widget for this session",
          palette: true,
          run: () => { closePage() },
        },
        {
          id: TUI_LANES_COMMAND_VALUE,
          title: TUI_LANES_COMMAND_TITLE,
          group: "OMO",
          description: "Open OMO lanes page",
          palette: true,
          slash: { name: "omo-lanes" },
          run: () => { openLanesPage() },
        },
        // BTW side commands are palette-first on purpose: no keybinding is
        // added, and no "/btw" slash is registered (the host builtin owns
        // that name; the server microlith claims "/side"). V2 has no
        // session_prompt takeover, so these navigate between sessions
        // instead of steering a prompt slot. Close deletes; open toggle
        // and navigate-away never do.
        {
          id: BTW_OPEN_COMMAND_ID,
          title: BTW_OPEN_COMMAND_TITLE,
          group: "OMO",
          description: "Open a side session for the current session",
          palette: true,
          run: () => openSideSession(),
        },
        {
          id: BTW_TOGGLE_COMMAND_ID,
          title: BTW_TOGGLE_COMMAND_TITLE,
          group: "OMO",
          description: "Pick a retained side session for this session",
          palette: true,
          run: () => openSidePicker(),
        },
        {
          id: BTW_CLOSE_COMMAND_ID,
          title: BTW_CLOSE_COMMAND_TITLE,
          group: "OMO",
          description: "Close and delete the current side session",
          palette: true,
          run: () => closeSideSession(),
        },
      ],
      bindings: [TUI_COMMAND_VALUE],
    }))
  } catch { /* keymap unavailable */ }
  try {
    ctx.lifecycle?.onDispose?.(() => { handle.close() })
  } catch { /* lifecycle unavailable */ }
  return handle
}

export function createTuiPluginV2(defaultOptions: RegisterTuiWidgetOptions = {}): {
  id: string
  setup: (ctx: unknown) => () => void
  tui: (api: TuiPluginApiLike, options?: TuiPluginOptionsLike | undefined, meta?: unknown) => Promise<void>
} {
  const legacy = createTuiPlugin(defaultOptions)
  return {
    id: TUI_PLUGIN_ID,
    setup: (ctx: unknown) => {
      let handle: TuiWidgetHandle | undefined
      try {
        const merged: RegisterTuiWidgetOptions = { ...defaultOptions }
        const ctxOptions = isRecord(ctx) ? ctx["options"] : undefined
        if (isRecord(ctxOptions)) {
          if (typeof ctxOptions["pagesDir"] === "string") merged.pagesDir = ctxOptions["pagesDir"]
          if (typeof ctxOptions["agentDir"] === "string") merged.agentDir = ctxOptions["agentDir"]
          if (typeof ctxOptions["doriDir"] === "string") merged.doriDir = ctxOptions["doriDir"]
          if (typeof ctxOptions["dataDir"] === "string") merged.dataDir = ctxOptions["dataDir"]
          if (isRecord(ctxOptions["env"])) merged.env = ctxOptions["env"] as NodeJS.ProcessEnv
          if (typeof ctxOptions["debounceMs"] === "number") merged.debounceMs = ctxOptions["debounceMs"]
        }
        handle = registerTuiWidgetV2(ctx, merged)
      } catch {
        handle = undefined
      }
      return () => { try { handle?.close() } catch { /* already closed */ } }
    },
    tui: legacy.tui,
  }
}

export interface TuiPluginOptionsLike {
  pagesDir?: string
  agentDir?: string
  doriDir?: string
  dataDir?: string
  env?: NodeJS.ProcessEnv
  debounceMs?: number
  [key: string]: unknown
}

export interface TuiPluginModuleLike {
  id: string
  tui: (
    api: TuiPluginApiLike,
    options?: TuiPluginOptionsLike | undefined,
    meta?: unknown,
  ) => Promise<void>
}

export function createTuiPlugin(defaultOptions: RegisterTuiWidgetOptions = {}): TuiPluginModuleLike {
  return {
    id: TUI_PLUGIN_ID,
    tui: async (api, options) => {
      try {
        const merged: RegisterTuiWidgetOptions = { ...defaultOptions }
        if (options && isRecord(options)) {
          if (typeof options.pagesDir === "string") merged.pagesDir = options.pagesDir
          if (typeof options.agentDir === "string") merged.agentDir = options.agentDir
          if (typeof options.doriDir === "string") merged.doriDir = options.doriDir
          if (typeof options.dataDir === "string") merged.dataDir = options.dataDir
          if (isRecord(options.env)) merged.env = options.env as NodeJS.ProcessEnv
          if (typeof options.debounceMs === "number") merged.debounceMs = options.debounceMs
        }
        registerTuiWidget(api, merged)
      } catch {
        // Setup must never throw into the host TUI.
      }
    },
  }
}

export const tuiPlugin: TuiPluginModuleLike = createTuiPlugin()

const v2PluginDef = createTuiPluginV2()

// The documented entry (docs/build/plugins): Plugin.define({id, setup}).
// The legacy `tui` field rides along so v1-shaped loaders still find it.
export default {
  ...Plugin.define({ id: TUI_PLUGIN_ID, setup: v2PluginDef.setup }),
  tui: v2PluginDef.tui,
}
