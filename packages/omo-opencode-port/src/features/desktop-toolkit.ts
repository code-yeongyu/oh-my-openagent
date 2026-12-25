import { spawnSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { chmod, mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import type { ToolContext } from "../kernel/host-types.ts"
import { defineFeature, type FeatureContext, type MicroFeature } from "../kernel/micro-feature.ts"
import { canonicalAgentDir } from "../kernel/paths.ts"

// desktop-toolkit (F14 replacement): Linux-native pure-OS-call surface. Every OS
// call goes through an injectable spawnSync-shaped runner so tests (and the
// capability-probe-first posture from the research) never need a real desktop.
// clipboard_write and window_activate are WRITE tier: they refuse to run unless
// __userConfirmed === true, and the refusal happens before the runner is touched.
// Read ops (status/windows/clipboard_read) are read tier.

export const DESKTOP_TOOLKIT_TOOLS = [
  "desktop_status",
  "desktop_windows",
  "desktop_window_activate",
  "desktop_clipboard_read",
  "desktop_clipboard_write",
  "desktop_notify",
  "desktop_open",
  "desktop_show_html",
  "desktop_toolkit",
] as const

export type DesktopToolkitToolName = (typeof DESKTOP_TOOLKIT_TOOLS)[number]

export const DESKTOP_PROBED_BINARIES = [
  "xdotool",
  "wmctrl",
  "ydotool",
  "wtype",
  "notify-send",
  "xclip",
  "xsel",
  "wl-copy",
  "xdg-open",
] as const

export type DesktopTier = "read" | "write"

export const DESKTOP_TOOL_TIERS: Record<string, DesktopTier> = {
  desktop_status: "read",
  desktop_windows: "read",
  desktop_clipboard_read: "read",
  desktop_clipboard_write: "write",
  desktop_window_activate: "write",
  desktop_notify: "write",
  desktop_open: "write",
  desktop_show_html: "write",
  desktop_toolkit: "write",
}

/** Unknown tools fail closed as write, mirroring classifyTier in computer-use. */
export function desktopToolTier(toolName: string): DesktopTier {
  return DESKTOP_TOOL_TIERS[toolName] ?? "write"
}

export const NO_WINDOW_LIST_API_ERROR = "no window list API on this compositor"
export const DESKTOP_TOOLKIT_GRANTS_KEY = "desktop-toolkit:grants"
const DEFAULT_TIMEOUT_MS = 5_000
const MAX_TITLE_CHARS = 200

export interface DesktopRunnerOptions {
  timeout?: number
  timeoutMs?: number
  encoding?: string
  input?: string | Uint8Array
  env?: NodeJS.ProcessEnv
}

export interface DesktopRunnerResult {
  stdout?: string | Uint8Array
  stderr?: string | Uint8Array
  status?: number | null
  error?: unknown
  output?: string | Uint8Array
}

export type DesktopRunner = (
  command: string,
  args: readonly string[],
  options?: DesktopRunnerOptions,
) => DesktopRunnerResult | string | Uint8Array | Promise<DesktopRunnerResult | string | Uint8Array>

export interface DesktopToolkitDeps {
  runner?: DesktopRunner
  run?: DesktopRunner
  spawnSyncImpl?: DesktopRunner
  spawnSync?: DesktopRunner
  runCommand?: DesktopRunner
  env?: NodeJS.ProcessEnv
  agentDir?: string
  timeoutMs?: number
  timeout?: number
}

export interface DesktopToolDefinition {
  description: string
  args: Record<string, unknown>
  execute(args: Record<string, unknown>, ctx?: ToolContext): Promise<unknown>
}

interface RunOutcome {
  ok: boolean
  stdout: string
  stderr: string
  status: number | null
  error?: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function errorMessage(err: unknown): string {
  if (typeof err === "string" && err !== "") return err
  if (err instanceof Error && err.message !== "") return err.message
  if (isRecord(err) && typeof err.message === "string" && err.message !== "") return err.message
  return "unknown error"
}

function toText(value: string | Uint8Array | undefined): string {
  if (value === undefined) return ""
  return typeof value === "string" ? value : new TextDecoder().decode(value)
}

function strArg(args: Record<string, unknown>, ...keys: string[]): string {
  for (const key of keys) {
    const value = args[key]
    if (typeof value === "string") return value
  }
  return ""
}

function normalizeTimeout(deps: DesktopToolkitDeps): number {
  const raw = deps.timeoutMs ?? deps.timeout
  return typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : DEFAULT_TIMEOUT_MS
}

function defaultRunner(command: string, args: readonly string[], options?: DesktopRunnerOptions): DesktopRunnerResult {
  const timeout = options?.timeoutMs ?? options?.timeout ?? DEFAULT_TIMEOUT_MS
  try {
    const result = spawnSync(command, [...args], {
      encoding: "utf8",
      timeout,
      maxBuffer: 1024 * 1024,
      ...(options?.input !== undefined ? { input: options.input } : {}),
    })
    return {
      stdout: result.stdout ?? "",
      stderr: result.stderr ?? "",
      status: result.status,
      ...(result.error ? { error: result.error } : {}),
    }
  } catch (err) {
    return { stdout: "", stderr: "", status: null, error: err }
  }
}

function sanitizeTitle(raw: string): string {
  return raw
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_TITLE_CHARS)
}

const WINDOW_ID_PATTERN = /^(0x)?[0-9a-fA-F]+$/i

function isValidWindowId(id: string): boolean {
  return id.length > 0 && id.length <= 64 && WINDOW_ID_PATTERN.test(id)
}

function isValidOpenTarget(target: string): boolean {
  return target.length > 0 && target.length <= 2048 && !target.startsWith("-") && !/[\u0000-\u001f\u007f]/.test(target)
}

/** Parse `wmctrl -l` output: "<id> <desktop> <host> <title...>". Geometry columns (the -lG shape) are tolerated. */
export function parseWmctrlWindows(stdout: string): Array<{ id: string; title: string }> {
  const windows: Array<{ id: string; title: string }> = []
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line === "") continue
    const match = line.match(/^(\S+)\s+(-?\d+)\s+(.*)$/)
    if (match === null) continue
    const id = match[1]!
    const rest = match[3]!
    const geometry = rest.match(/^\S+\s+(-?\d+)\s+(-?\d+)\s+(\d+)\s+(\d+)\s*(.*)$/)
    const title = geometry !== null ? geometry[5]!.trim() : rest.includes(" ") ? rest.slice(rest.indexOf(" ") + 1).trim() : ""
    windows.push({ id, title })
  }
  return windows
}

export function createDesktopToolkitFeature(deps: DesktopToolkitDeps = {}): MicroFeature {
  const runner: DesktopRunner =
    deps.runner ?? deps.run ?? deps.spawnSyncImpl ?? deps.spawnSync ?? deps.runCommand ?? defaultRunner
  const timeoutMs = normalizeTimeout(deps)
  const envExplicit = deps.env !== undefined
  const env: NodeJS.ProcessEnv = deps.env ?? process.env

  const fallbackGrants = new Map<string, Set<string>>()
  let grants = fallbackGrants

  const invoke = async (
    command: string,
    args: readonly string[],
    options?: { input?: string | Uint8Array },
  ): Promise<RunOutcome> => {
    let raw: unknown
    try {
      raw = await runner(command, [...args], {
        timeout: timeoutMs,
        timeoutMs,
        encoding: "utf8",
        ...(options?.input !== undefined ? { input: options.input } : {}),
      })
    } catch (err) {
      return { ok: false, stdout: "", stderr: "", status: null, error: errorMessage(err) }
    }
    if (typeof raw === "string") return { ok: true, stdout: raw, stderr: "", status: 0 }
    if (raw instanceof Uint8Array) return { ok: true, stdout: toText(raw), stderr: "", status: 0 }
    if (!isRecord(raw)) {
      return { ok: false, stdout: "", stderr: "", status: null, error: `${command} produced no result` }
    }
    const stdout = toText(typeof raw.stdout === "string" || raw.stdout instanceof Uint8Array ? (raw.stdout as string | Uint8Array) : (raw.output as string | Uint8Array | undefined))
    const stderr = toText(raw.stderr as string | Uint8Array | undefined)
    const status = typeof raw.status === "number" ? raw.status : raw.status === null ? null : undefined
    if (raw.error !== undefined && raw.error !== null && raw.error !== "") {
      return { ok: false, stdout, stderr, status: status ?? null, error: errorMessage(raw.error) }
    }
    if (status === null) {
      return { ok: false, stdout, stderr, status: null, error: stderr.trim() !== "" ? stderr.trim() : `${command} terminated without an exit status` }
    }
    if (status !== undefined && status !== 0) {
      return { ok: false, stdout, stderr, status, error: stderr.trim() !== "" ? `${command} exited ${status}: ${stderr.trim()}` : `${command} exited ${status}` }
    }
    return { ok: true, stdout, stderr, status: status ?? 0 }
  }

  const probeBinary = async (name: string): Promise<{ present: boolean; path: string | null }> => {
    const outcome = await invoke("which", [name])
    if (!outcome.ok) return { present: false, path: null }
    const firstLine = outcome.stdout.split(/\r?\n/).map((line) => line.trim()).find((line) => line !== "")
    // A success exit from `which` counts as present even with empty output
    // (some runners report presence by status alone).
    return { present: true, path: firstLine ?? null }
  }

  /** Attempt each candidate in order; the first success wins. Failures are collected honestly. */
  const attemptChain = async (
    candidates: Array<{ command: string; args: readonly string[]; input?: string }>,
  ): Promise<{ outcome: RunOutcome; command: string } | { outcome: RunOutcome; command: string; exhausted: true }> => {
    let last: { outcome: RunOutcome; command: string } = {
      outcome: { ok: false, stdout: "", stderr: "", status: null, error: "no candidate attempted" },
      command: candidates[0]?.command ?? "",
    }
    for (const candidate of candidates) {
      const outcome = await invoke(candidate.command, candidate.args, candidate.input !== undefined ? { input: candidate.input } : {})
      last = { outcome, command: candidate.command }
      if (outcome.ok) return { outcome, command: candidate.command }
    }
    return { ...last, exhausted: true }
  }

  const confirmRefusal = (toolName: string): { ok: false; tier: "write"; error: string } => ({
    ok: false,
    tier: "write",
    error: `${toolName} requires user confirmation`,
  })

  const isConfirmed = (args: Record<string, unknown>): boolean =>
    args.__userConfirmed === true || args.userConfirmed === true

  const sessionOf = (ctx?: ToolContext): string => (ctx?.sessionID ? ctx.sessionID : "unknown")
  const heldFor = (sessionID: string): string[] => [...(grants.get(sessionID) ?? [])]

  const desktopStatus: DesktopToolDefinition = {
    description:
      "Probe which desktop helper binaries exist on this host (xdotool, wmctrl, ydotool, wtype, notify-send, xclip, xsel, wl-copy, xdg-open) via `which`, and report the display session. Read tier.",
    args: {},
    async execute() {
      const tools: Record<string, boolean> = {}
      const paths: Record<string, string | null> = {}
      const available: string[] = []
      const missing: string[] = []
      for (const name of DESKTOP_PROBED_BINARIES) {
        const probe = await probeBinary(name)
        tools[name] = probe.present
        paths[name] = probe.path
        if (probe.present) available.push(name)
        else missing.push(name)
      }
      return {
        ok: true,
        tier: "read" as const,
        tools,
        binaries: tools,
        paths,
        available,
        missing,
        session: {
          wayland: Boolean(env.WAYLAND_DISPLAY),
          display: Boolean(env.DISPLAY),
          WAYLAND_DISPLAY: env.WAYLAND_DISPLAY ?? null,
          DISPLAY: env.DISPLAY ?? null,
        },
        platform: process.platform,
      }
    },
  }

  const desktopWindows: DesktopToolDefinition = {
    description:
      "List top-level windows: wmctrl -l first (id,title), xdotool search --name fallback. When no backend answers, returns the honest no-window-list-API error with an empty list. Read tier.",
    args: { filter: { type: "object" } },
    async execute(args) {
      const filter = isRecord(args.filter) ? args.filter : {}
      const applyFilter = (list: Array<{ id: string; title: string }>): Array<{ id: string; title: string }> => {
        let out = list
        const wantedId = typeof filter.id === "string" && filter.id !== "" ? filter.id : null
        if (wantedId !== null) out = out.filter((w) => w.id === wantedId)
        const wantedTitle = typeof filter.title === "string" && filter.title !== "" ? filter.title.toLowerCase() : null
        if (wantedTitle !== null) out = out.filter((w) => w.title.toLowerCase().includes(wantedTitle))
        return out
      }
      const wmctrl = await invoke("wmctrl", ["-l"])
      if (wmctrl.ok) {
        return { ok: true, tier: "read" as const, backend: "wmctrl", windows: applyFilter(parseWmctrlWindows(wmctrl.stdout)) }
      }
      const search = await invoke("xdotool", ["search", "--name", ""])
      if (search.ok) {
        const windows: Array<{ id: string; title: string }> = []
        for (const rawLine of search.stdout.split(/\r?\n/)) {
          const line = rawLine.trim()
          if (line === "") continue
          const inline = line.match(/^(\S+)\s+(.+)$/)
          if (inline !== null && /^\d+$/.test(inline[1]!) && inline[2]!.trim() !== "" && /[^\d]/.test(inline[2]!)) {
            windows.push({ id: inline[1]!, title: inline[2]!.trim() })
            continue
          }
          const id = inline !== null ? inline[1]! : line
          const name = await invoke("xdotool", ["getwindowname", id])
          windows.push({ id, title: name.ok ? name.stdout.trim() : "" })
        }
        return { ok: true, tier: "read" as const, backend: "xdotool", windows: applyFilter(windows) }
      }
      return { ok: false, tier: "read" as const, error: NO_WINDOW_LIST_API_ERROR, windows: [] }
    },
  }

  const desktopWindowActivate: DesktopToolDefinition = {
    description:
      "Bring one window to the foreground by id (wmctrl -i -a, xdotool windowactivate fallback). The id must be hex. WRITE tier: requires __userConfirmed=true; activation steals focus.",
    args: { id: { type: "string" }, __userConfirmed: { type: "boolean" } },
    async execute(args, ctx) {
      void ctx
      if (!isConfirmed(args)) return confirmRefusal("desktop_window_activate")
      const id = strArg(args, "id", "windowId", "window_id").trim()
      if (!isValidWindowId(id)) return { ok: false, tier: "write" as const, error: `invalid window id: ${id === "" ? "(empty)" : id}` }
      const attempt = await attemptChain([
        { command: "wmctrl", args: ["-i", "-a", id] },
        { command: "xdotool", args: ["windowactivate", "--sync", id] },
      ])
      if (!attempt.outcome.ok) {
        return { ok: false, tier: "write" as const, error: attempt.outcome.error ?? "window activation failed" }
      }
      return { ok: true, tier: "write" as const, id, backend: attempt.command }
    },
  }

  const clipboardReadCandidates = (selection: string): Array<{ command: string; args: readonly string[] }> => {
    const xclipArgs = selection === "primary" ? ["-o", "-selection", "primary"] : ["-o", "-selection", "clipboard"]
    const xclip = { command: "xclip", args: xclipArgs }
    const wlPaste = { command: "wl-paste", args: ["--no-newline"] }
    const xsel = { command: "xsel", args: selection === "primary" ? ["--primary", "--output"] : ["--clipboard", "--output"] }
    // When the caller injects an explicit env with a Wayland seat, prefer wl-paste;
    // otherwise the pinned chain is xclip first, wl-paste fallback, then xsel.
    return envExplicit && Boolean(env.WAYLAND_DISPLAY) ? [wlPaste, xclip, xsel] : [xclip, wlPaste, xsel]
  }

  const desktopClipboardRead: DesktopToolDefinition = {
    description:
      "Read the clipboard text (user data): xclip -o -selection clipboard, wl-paste fallback, then xsel. Read tier. Returns the exact text.",
    args: { selection: { type: "string" } },
    async execute(args) {
      const selection = strArg(args, "selection") === "primary" ? "primary" : "clipboard"
      const attempt = await attemptChain(clipboardReadCandidates(selection))
      if (!attempt.outcome.ok) {
        return {
          ok: false,
          tier: "read" as const,
          error: attempt.outcome.error ?? "clipboard read unavailable (no xclip, wl-paste, or xsel)",
        }
      }
      return { ok: true, tier: "read" as const, selection, backend: attempt.command, text: attempt.outcome.stdout }
    },
  }

  const desktopClipboardWrite: DesktopToolDefinition = {
    description:
      "Replace the clipboard text: xclip -i -selection clipboard (stdin), wl-copy fallback. WRITE tier: requires __userConfirmed=true. Selection ownership lives in the writing helper process, so persistence is not guaranteed.",
    args: { text: { type: "string" }, __userConfirmed: { type: "boolean" } },
    async execute(args) {
      if (!isConfirmed(args)) return confirmRefusal("desktop_clipboard_write")
      const text = strArg(args, "text", "value", "content")
      if (typeof args.text !== "string" && typeof args.value !== "string" && typeof args.content !== "string") {
        return { ok: false, tier: "write" as const, error: "text required" }
      }
      const attempt = await attemptChain([
        { command: "xclip", args: ["-i", "-selection", "clipboard"], input: text },
        { command: "wl-copy", args: [], input: text },
      ])
      if (!attempt.outcome.ok) {
        return { ok: false, tier: "write" as const, error: attempt.outcome.error ?? "clipboard write unavailable (no xclip or wl-copy)" }
      }
      return { ok: true, tier: "write" as const, backend: attempt.command }
    },
  }

  const desktopNotify: DesktopToolDefinition = {
    description: "Send a desktop notification via notify-send <title> [body], with optional urgency low|normal|critical.",
    args: {
      title: { type: "string" },
      body: { type: "string" },
      urgency: { type: "string" },
    },
    async execute(args) {
      const title = strArg(args, "title", "summary", "subject")
      if (title.trim() === "") return { ok: false, error: "title required" }
      const body = strArg(args, "body", "message")
      const urgency = strArg(args, "urgency")
      if (urgency !== "" && urgency !== "low" && urgency !== "normal" && urgency !== "critical") {
        return { ok: false, error: `invalid urgency: ${urgency}` }
      }
      const notifyArgs: string[] = []
      if (urgency !== "") notifyArgs.push("-u", urgency)
      notifyArgs.push(title)
      if (body !== "") notifyArgs.push(body)
      const outcome = await invoke("notify-send", notifyArgs)
      if (!outcome.ok) return { ok: false, error: outcome.error ?? "notify-send unavailable" }
      return { ok: true, notified: true, title }
    },
  }

  const desktopOpen: DesktopToolDefinition = {
    description: "Open a URL or path with xdg-open (detached). Reports spawn success only; xdg-open exit status does not prove the target opened.",
    args: { target: { type: "string" } },
    async execute(args) {
      const target = strArg(args, "target", "url", "path")
      if (!isValidOpenTarget(target)) {
        return { ok: false, error: target === "" ? "target required" : `invalid target: ${target}` }
      }
      const outcome = await invoke("xdg-open", [target])
      if (!outcome.ok) return { ok: false, error: outcome.error ?? "xdg-open unavailable" }
      return { ok: true, launched: true, target }
    },
  }

  const resolveAgentDir = (ctx?: FeatureContext): string =>
    deps.agentDir ?? ctx?.paths?.agentDir ?? canonicalAgentDir(env)

  let agentDir = deps.agentDir ?? canonicalAgentDir(env)

  const desktopShowHtml: DesktopToolDefinition = {
    description:
      "Write an HTML page under <agentDir>/pages/<id>.html plus a <id>.json spec {title, kind, htmlPath, chart?, table?, imagePath?} (pages dir mode 0700). Pass chart {type:\"bar\"|\"line\",labels:[],values:[]} or table {head:[],rows:[[]]} so the TUI sidebar renders it natively (bars/table) instead of text fallback. Returns {id, path, specPath}. The html is never echoed back.",
    args: {
      html: { type: "string" },
      title: { type: "string" },
      chart: { type: "object" },
      table: { type: "object" },
      kind: { type: "string" },
      imagePath: { type: "string" },
    },
    async execute(args) {
      const html = strArg(args, "html", "content")
      if (html === "") return { ok: false, error: "html required" }
      const title = sanitizeTitle(strArg(args, "title"))
      if (title === "") return { ok: false, error: "title required" }
      const id = randomUUID()
      const pagesDir = join(agentDir, "pages")
      const htmlPath = join(pagesDir, `${id}.html`)
      const specPath = join(pagesDir, `${id}.json`)
      const chartRaw = args["chart"]
      const tableRaw = args["table"]
      const chart = isRecord(chartRaw) && Array.isArray(chartRaw["labels"]) && Array.isArray(chartRaw["values"])
        ? { type: chartRaw["type"] === "line" ? "line" : "bar", labels: chartRaw["labels"].map(String), values: chartRaw["values"].map((v) => Number(v) || 0) }
        : undefined
      const table = isRecord(tableRaw) && Array.isArray(tableRaw["head"]) && Array.isArray(tableRaw["rows"])
        ? { head: tableRaw["head"].map(String), rows: (tableRaw["rows"] as unknown[]).map((r) => (Array.isArray(r) ? r.map(String) : [String(r)])) }
        : undefined
      const kindArg = strArg(args, "kind")
      const kind = chart ? "chart" : table ? "table" : kindArg === "chart" || kindArg === "table" ? kindArg : "page"
      // Optional pre-rendered screenshot (e.g. from browser_bridge_screenshot):
      // the TUI widget renders it as a terminal image instead of text fallback.
      const imagePathArg = strArg(args, "imagePath", "image", "screenshotPath")
      const spec = { title, kind, htmlPath, ...(chart ? { chart } : {}), ...(table ? { table } : {}), ...(imagePathArg ? { imagePath: imagePathArg } : {}) }
      try {
        await mkdir(pagesDir, { recursive: true, mode: 0o700 })
        try {
          await chmod(pagesDir, 0o700)
        } catch {
          void 0
        }
        await writeFile(htmlPath, html, { encoding: "utf8", mode: 0o600 })
        await writeFile(specPath, `${JSON.stringify(spec, null, 2)}\n`, { encoding: "utf8", mode: 0o600 })
      } catch (err) {
        return { ok: false, error: `failed to write page: ${errorMessage(err)}` }
      }
      return { ok: true, id, path: htmlPath, specPath }
    },
  }

  const desktopToolkit: DesktopToolDefinition = {
    description:
      "Desktop toolkit grant latch (F14 replacement): {op:\"acquire\"|\"status\"|\"release\", toolkit} grants are held per session in the host services map. Never returns tokens or endpoints.",
    args: { op: { type: "string" }, toolkit: { type: "string" } },
    async execute(args, ctx) {
      const sessionID = sessionOf(ctx)
      const op = strArg(args, "op", "action", "operation")
      const toolkit = strArg(args, "toolkit", "name").trim()
      if (op === "acquire") {
        if (toolkit === "") return { ok: false, op, error: "toolkit required" }
        let held = grants.get(sessionID)
        if (held === undefined) {
          held = new Set<string>()
          grants.set(sessionID, held)
        }
        held.add(toolkit)
        return { ok: true, op, toolkit, granted: true, held: [...held] }
      }
      if (op === "status") {
        const held = heldFor(sessionID)
        return {
          ok: true,
          op,
          toolkit: toolkit === "" ? null : toolkit,
          ...(toolkit === "" ? {} : { granted: held.includes(toolkit) }),
          held,
          grants: [...held],
        }
      }
      if (op === "release") {
        const heldSet = grants.get(sessionID)
        if (toolkit === "") {
          const released = heldSet !== undefined ? [...heldSet] : []
          grants.delete(sessionID)
          return { ok: true, op, toolkit: null, released, held: [] as string[] }
        }
        const released = heldSet?.has(toolkit) === true ? [toolkit] : []
        heldSet?.delete(toolkit)
        if (heldSet !== undefined && heldSet.size === 0) grants.delete(sessionID)
        return { ok: true, op, toolkit, released, held: heldFor(sessionID) }
      }
      return { ok: false, op: op === "" ? null : op, error: `invalid op: ${op === "" ? "(missing)" : op}` }
    },
  }

  return defineFeature({
    name: "desktop-toolkit",
    apiVersion: 1,
    provides: ["desktop-toolkit"],
    claims: { tools: [...DESKTOP_TOOLKIT_TOOLS], skills: ["desktop-toolkit"] },
    init(ctx) {
      const services = (ctx as FeatureContext | undefined)?.services
      if (services instanceof Map) {
        const existing = services.get(DESKTOP_TOOLKIT_GRANTS_KEY)
        if (existing instanceof Map) {
          grants = existing as Map<string, Set<string>>
        } else {
          grants = new Map<string, Set<string>>()
          services.set(DESKTOP_TOOLKIT_GRANTS_KEY, grants)
        }
      }
      agentDir = resolveAgentDir(ctx as FeatureContext | undefined)
      return {
        tools: {
          desktop_status: desktopStatus,
          desktop_windows: desktopWindows,
          desktop_window_activate: desktopWindowActivate,
          desktop_clipboard_read: desktopClipboardRead,
          desktop_clipboard_write: desktopClipboardWrite,
          desktop_notify: desktopNotify,
          desktop_open: desktopOpen,
          desktop_show_html: desktopShowHtml,
          desktop_toolkit: desktopToolkit,
        },
      }
    },
  })
}

export const createDesktopToolkit = createDesktopToolkitFeature
export const createDesktopToolsFeature = createDesktopToolkitFeature
export default createDesktopToolkitFeature
