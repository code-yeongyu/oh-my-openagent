// Hermes-parity reimplementation (Nous Research Hermes Agent, MIT).
// Source behavior: `hermes-agent` tools/computer_use/schema.py +
// tools/computer_use_tool.py (COMPUTER_USE_SCHEMA; som/vision/ax modes,
// background-first delivery ladder), tools/browser_use_cli.py
// (BROWSER_EXEC_SCHEMA), tools/browser_cdp_tool.py (BROWSER_CDP_SCHEMA;
// loopback CDP endpoint, stateless raw method passthrough),
// tools/browser_dialog_tool.py (BROWSER_DIALOG_SCHEMA),
// tools/browser_vault_tool.py (BROWSER_VAULT_SCHEMA; opaque handles only,
// secrets never enter the conversation), tools/preview_tool.py
// (PREVIEW_SCHEMA), tools/drive_preview_tool.py (ACT_PREVIEW_SCHEMA),
// tools/annotate_preview_tool.py, tools/read_window_tool.py,
// tools/focus_pane_tool.py, tools/react_to_message_tool.py,
// tools/tour_tool.py (TOUR_SCHEMA), tools/tip_tool.py (TIP_SCHEMA),
// tools/set_theme_tool.py, tools/setup_beat_tool.py (SETUP_BEAT_SCHEMA),
// tools/project_tools.py, tools/connectors/catalog_tool.py
// (MANAGE_CATALOG_SCHEMA), tools/connectors/tool.py (MANAGE_CONNECTIONS_SCHEMA).
// W5 rows H040-H108 (T25-T29, T50-T62). SHELLS: dispatch to injected deps
// (existing computer-use / browser-bridge substrates or W9 engines). In-shell
// guards: browser_cdp non-loopback endpoints refused here (CDP engine is
// loopback-only, W9); browser_vault literal secret args refused sentinel-safe
// (values never echoed; vault custody is W1 secret-store refs only).
// No network, no spawn, no secret values accepted or returned.
//
// Service deps (factory field -> ctx.services keys -> refusal codes):
//   computerService -> "computer-use", "hermes-computer-service" -> hermes_computer_use_service_missing
//   browserService  -> "browser-bridge", "hermes-browser-service" -> hermes_browser_exec_service_missing / hermes_browser_cdp_service_missing / hermes_browser_dialog_service_missing
//   browserVault    -> "hermes-browser-vault-service"             -> hermes_browser_vault_service_missing (literal-secret guard runs first)
//   desktopService  -> "hermes-desktop-service"                    -> hermes_<tool>_service_missing

import type { V1ToolDefinition } from "../kernel/host-types.ts"
import { defineFeature, type FeatureContext, type MicroFeature } from "../kernel/micro-feature.ts"
import type { HermesDispatchHandler } from "./hermes-dispatch.ts"

export const HERMES_DESKTOP_TOOL_NAMES = [
  "computer_use",
  "browser_exec",
  "browser_cdp",
  "browser_dialog",
  "browser_vault",
  "desktop_preview",
  "drive_preview",
  "annotate_preview",
  "read_window_below",
  "focus_pane",
  "react_to_message",
  "gui_tour",
  "show_tip",
  "set_theme",
  "setup_beat",
  "desktop_project",
  "manage_catalog",
  "manage_connections",
] as const

export interface HermesToolSchemaDef {
  name: string
  description: string
  parameters: Record<string, unknown>
}

function def(name: string, description: string, properties: Record<string, unknown>, required: string[] = []): HermesToolSchemaDef {
  return { name, description, parameters: { type: "object", properties, required } }
}

export const HERMES_DESKTOP_SCHEMAS: Record<string, HermesToolSchemaDef> = {
  computer_use: def("computer_use", "Background desktop control (capture/click/type/scroll/drag...) without stealing focus. Capture is free; inputs require approval at the engine unless auto-approved. Element targets are 1-based indices from the latest som capture; delivery tries background first, foreground escalation is a separate approval.", {
    action: { type: "string", enum: ["capture", "click", "double_click", "right_click", "middle_click", "drag", "scroll", "type", "key", "set_value", "wait", "list_apps", "list_windows", "focus_app", "run_steps"] },
    mode: { type: "string", enum: ["som", "vision", "ax"] },
    app: { type: "string" },
    pid: { type: "integer" },
    window_id: { type: "string" },
    element: { type: "integer" },
    coordinate: { type: "array", items: { type: "number" } },
    button: { type: "string" },
    modifiers: { type: "array", items: { type: "string" } },
    from_element: { type: "integer" },
    to_element: { type: "integer" },
    from_coordinate: { type: "array", items: { type: "number" } },
    to_coordinate: { type: "array", items: { type: "number" } },
    direction: { type: "string" },
    amount: { type: "number" },
    value: { type: "string" },
    text: { type: "string" },
    keys: { type: "array", items: { type: "string" } },
    seconds: { type: "number", description: "wait seconds, max 30 at the engine" },
    raise_window: { type: "boolean" },
    delivery_mode: { type: "string", enum: ["background", "foreground"] },
    bring_to_front: { type: "boolean" },
  }, ["action"]),
  browser_exec: def("browser_exec", "Drive a real browser with Python over CDP using pre-imported browser-harness helpers. Named sessions are isolated daemon+browser instances at the engine. Sessions whose toolsets lack terminal never see this tool.", {
    code: { type: "string" },
    session: { type: "string" },
    timeout_s: { type: "number" },
    local: { type: "boolean", description: "Dynamic: present only when a local backend is possible" },
  }, ["code"]),
  browser_cdp: def("browser_cdp", "Raw Chrome DevTools Protocol command (escape hatch). Requires a reachable loopback CDP endpoint; non-loopback endpoints are refused in-shell. Browser-level methods omit target/frame, page-level pass target_id, OOPIF scope passes frame_id. Stateless calls persist no sessions/events.", {
    method: { type: "string" },
    params: { type: "object" },
    target_id: { type: "string" },
    frame_id: { type: "string" },
    timeout: { type: "number" },
    endpoint: { type: "string", description: "Optional CDP endpoint URL; loopback only, refused in-shell otherwise" },
  }, ["method"]),
  browser_dialog: def("browser_dialog", "Accept/dismiss a native JS dialog blocking the page. Only fires for dialogs the CDP supervisor captured.", {
    action: { type: "string", enum: ["accept", "dismiss"] },
    prompt_text: { type: "string" },
    dialog_id: { type: "string" },
  }, ["action"]),
  browser_vault: def("browser_vault", "Fill saved logins/2FA/cards/addresses on the current page from a vault. Secrets never enter the conversation: the model handles opaque handles only (list first establishes handles). Literal secret arguments are refused in-shell; custody is W1 secret-store refs only.", {
    action: { type: "string" },
    handle: { type: "string", description: "Opaque vault handle from list; never a secret value" },
    backend: { type: "string" },
    label: { type: "string" },
    target: { type: "string" },
  }, ["action"]),
  desktop_preview: def("desktop_preview", "Open/close/read the preview pane beside the chat. Open accepts bare domains, localhost dev servers, and file paths (HTML renders live); scoped to the current window only.", {
    action: { type: "string" },
    url: { type: "string" },
    label: { type: "string" },
    start: { type: "integer" },
    count: { type: "integer" },
  }, ["action"]),
  drive_preview: def("drive_preview", "Act on the preview-pane page (fill forms, click flows). Must start with action='elements', which inventories clickable/typable things as refs; refs expire with page state.", {
    action: { type: "string" },
    ref: { type: "string" },
    selector: { type: "string" },
    text: { type: "string" },
    submit: { type: "boolean" },
    key: { type: "string" },
    allow_shortcut: { type: "boolean" },
    amount: { type: "number" },
    to: { type: "string" },
    max: { type: "integer" },
    full: { type: "boolean" },
  }, ["action"]),
  annotate_preview: def("annotate_preview", "Place lasting highlight marks on preview elements (persist where drive_preview fades do not); operates on refs from the elements inventory.", {
    action: { type: "string" },
    ref: { type: "string" },
    selector: { type: "string" },
    label: { type: "string" },
  }),
  read_window_below: def("read_window_below", "Identify the OS window behind the desktop window. Returns {window:{app,title,bounds,id}, frontmost, platform}; title may be empty when the OS withholds it.", {}),
  focus_pane: def("focus_pane", "Show a named desktop pane (chat/files/terminal/review/sessions). For URLs/files use desktop_preview instead.", {
    pane: { type: "string" },
  }, ["pane"]),
  react_to_message: def("react_to_message", "Tapback-react to a chat message with one emoji.", {
    emoji: { type: "string" },
    message_row_id: { type: "string" },
    messages_back: { type: "integer" },
  }, ["emoji"]),
  gui_tour: def("gui_tour", "Guided dim/highlight/popover tour of app or preview surface. General look-around is one action='start' call; selectors come from action='targets'.", {
    action: { type: "string" },
    surface: { type: "string" },
    selector: { type: "string" },
    title: { type: "string" },
    text: { type: "string" },
    side: { type: "string" },
    steps: { type: "array", items: { type: "object" } },
    preset: { type: "string" },
    step_index: { type: "integer" },
  }, ["action"]),
  show_tip: def("show_tip", "Point at one UI element with an arrow bubble. Selectors come from tour(action='targets'), prefer stable:true, never guess.", {
    text: { type: "string" },
    selector: { type: "string" },
    title: { type: "string" },
    side: { type: "string" },
  }, ["text", "selector"]),
  set_theme: def("set_theme", "Change desktop accent colour, light/dark mode, or layout. picker shows the user a picker card instead of applying values; the result reports what was applied.", {
    accent: { type: "string" },
    mode: { type: "string" },
    layout: { type: "string" },
    picker: { type: "boolean" },
  }),
  setup_beat: def("setup_beat", "First-run onboarding card in-chat: show a beat, wait for the user, return the answer + next step. Folds in only for the onboarding chat.", {
    beat: { type: "string" },
    question: { type: "string" },
    value: { type: "string" },
    skip: { type: "boolean" },
    suggest: { type: "string" },
    options: { type: "array", items: { type: "string" } },
  }, ["beat"]),
  desktop_project: def("desktop_project", "Create/switch named desktop Projects (workspaces). Create anchors to a repo/folder via path; the current chat stays put.", {
    action: { type: "string" },
    name: { type: "string" },
    path: { type: "string" },
  }),
  manage_catalog: def("manage_catalog", "Search catalog plugins/skills hub; install through a per-item approval card. The model sends catalog ids only; pin/scan/target/activation are the host's. Registry dispatch without a card callback answers with the CLI install pointer.", {
    action: { type: "string", enum: ["search", "install"] },
    kind: { type: "string", enum: ["plugin", "skill"] },
    query: { type: "string" },
    items: { type: "array", items: { type: "object", properties: { kind: { type: "string" }, id: { type: "string" } }, required: ["kind", "id"] } },
    reason: { type: "string" },
  }, ["action"]),
  manage_connections: def("manage_connections", "Connector account status/authorization + plain MCP server management in one status view. Status is cached; force reconnects (restart authorization/account switch).", {
    action: { type: "string" },
    connectors: { type: "array", items: { type: "string" } },
    kind: { type: "string", enum: ["all", "hosted", "mcp"] },
    state: { type: "string" },
    query: { type: "string" },
    force: { type: "boolean" },
  }),
}

export type HermesDesktopService =
  | ((args: Record<string, unknown>) => Promise<unknown>)
  | Record<string, unknown>

export interface HermesDesktopDeps {
  computerService?: HermesDesktopService
  browserService?: HermesDesktopService
  browserVault?: HermesDesktopService
  desktopService?: HermesDesktopService
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function servicesFrom(callCtx: Record<string, unknown>): Map<string, unknown> | undefined {
  const candidate = callCtx["services"]
  return candidate instanceof Map ? candidate : undefined
}

async function invokeService(
  service: unknown,
  args: Record<string, unknown>,
  methods: readonly string[],
): Promise<unknown> {
  if (typeof service === "function") {
    return await (service as (a: Record<string, unknown>) => Promise<unknown>)(args)
  }
  if (isRecord(service)) {
    for (const method of methods) {
      const fn = service[method]
      if (typeof fn === "function") {
        return await (fn as (a: Record<string, unknown>) => Promise<unknown>).call(service, args)
      }
    }
  }
  throw new Error("service dep is present but not callable (no function or known method)")
}

function refusal(code: string, tool: string, depKey: string): Record<string, unknown> {
  return {
    ok: false,
    code,
    error: `${code}: tool '${tool}' requires the injected dep '${depKey}'; none was provided, so the call is refused instead of inventing output`,
    tool,
    missingDep: depKey,
  }
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"])

export function isLoopbackCdpEndpoint(endpoint: string): boolean {
  try {
    const url = new URL(endpoint)
    return LOOPBACK_HOSTS.has(url.hostname.toLowerCase())
  } catch {
    return false
  }
}

const SECRET_ARG_KEY = /password|passwd|secret|token|api[_-]?key|cvv|cvc|card[_-]?number|one[_-]?time|otp|pin\b/i

/** Sentinel-safe literal-secret scan: returns offending key names only, never values. */
export function literalSecretArgKeys(args: Record<string, unknown>): string[] {
  const hits: string[] = []
  for (const [key, value] of Object.entries(args)) {
    if (typeof value === "string" && value !== "" && SECRET_ARG_KEY.test(key)) hits.push(key)
  }
  return hits
}

export function createHermesDesktopHandlers(deps: HermesDesktopDeps = {}): Record<string, HermesDispatchHandler> {
  const delegated = (
    tool: string,
    code: string,
    depKey: string,
    resolve: (callCtx: Record<string, unknown>) => unknown,
    methods: readonly string[],
  ): HermesDispatchHandler =>
    async (args, callCtx) => {
      const dep = resolve(callCtx)
      if (dep === undefined) return refusal(code, tool, depKey)
      return invokeService(dep, { ...args, sessionID: callCtx["sessionID"] }, methods)
    }

  const computerUse = delegated("computer_use", "hermes_computer_use_service_missing", "hermes-computer-service", (callCtx) => {
    const services = servicesFrom(callCtx)
    return deps.computerService ?? services?.get("computer-use") ?? services?.get("hermes-computer-service")
  }, ["computerUse", "execute", "run"])

  const resolveBrowser = (callCtx: Record<string, unknown>): unknown => {
    const services = servicesFrom(callCtx)
    return deps.browserService ?? services?.get("browser-bridge") ?? services?.get("hermes-browser-service")
  }

  const browserExec = delegated("browser_exec", "hermes_browser_exec_service_missing", "hermes-browser-service", resolveBrowser, ["browserExec", "execute", "run"])

  const browserCdp: HermesDispatchHandler = async (args, callCtx) => {
    const endpoint = typeof args["endpoint"] === "string" ? (args["endpoint"] as string) : undefined
    if (endpoint !== undefined && endpoint !== "" && !isLoopbackCdpEndpoint(endpoint)) {
      return {
        ok: false,
        code: "hermes_browser_cdp_non_loopback_refused",
        error: "hermes_browser_cdp_non_loopback_refused: browser_cdp endpoints must be loopback (localhost/127.0.0.1/[::1]); the CDP engine is loopback-only and non-loopback endpoints are refused in-shell",
        tool: "browser_cdp",
      }
    }
    const dep = resolveBrowser(callCtx)
    if (dep === undefined) return refusal("hermes_browser_cdp_service_missing", "browser_cdp", "hermes-browser-service")
    return invokeService(dep, { ...args, sessionID: callCtx["sessionID"] }, ["browserCdp", "cdp", "execute"])
  }

  const browserDialog = delegated("browser_dialog", "hermes_browser_dialog_service_missing", "hermes-browser-service", resolveBrowser, ["browserDialog", "execute"])

  const browserVault: HermesDispatchHandler = async (args, callCtx) => {
    const secretKeys = literalSecretArgKeys(args)
    if (secretKeys.length > 0) {
      return {
        ok: false,
        code: "hermes_browser_vault_literal_secret_refused",
        error: `hermes_browser_vault_literal_secret_refused: browser_vault refuses literal secret arguments (offending fields: ${secretKeys.join(", ")}); pass opaque handles only, values stay behind W1 secret-store refs`,
        tool: "browser_vault",
        offendingFields: secretKeys,
      }
    }
    const services = servicesFrom(callCtx)
    const dep = deps.browserVault ?? services?.get("hermes-browser-vault-service")
    if (dep === undefined) return refusal("hermes_browser_vault_service_missing", "browser_vault", "hermes-browser-vault-service")
    return invokeService(dep, { ...args, sessionID: callCtx["sessionID"] }, ["browserVault", "vault", "execute"])
  }

  const desktopDelegated = (tool: string): HermesDispatchHandler =>
    delegated(tool, `hermes_${tool}_service_missing`, "hermes-desktop-service", (callCtx) => {
      const services = servicesFrom(callCtx)
      return deps.desktopService ?? services?.get("hermes-desktop-service")
    }, [tool, "execute", "run"])

  const handlers: Record<string, HermesDispatchHandler> = {
    computer_use: computerUse,
    browser_exec: browserExec,
    browser_cdp: browserCdp,
    browser_dialog: browserDialog,
    browser_vault: browserVault,
  }
  for (const tool of HERMES_DESKTOP_TOOL_NAMES) {
    if (handlers[tool] === undefined) handlers[tool] = desktopDelegated(tool)
  }
  return handlers
}

export function parseHermesToolsDesktopConfig(input: unknown): Record<string, unknown> {
  if (input !== null && typeof input === "object" && !Array.isArray(input)) {
    return input as Record<string, unknown>
  }
  return {}
}

export function createHermesToolsDesktopFeature(deps: HermesDesktopDeps = {}): MicroFeature<Record<string, unknown>> {
  return defineFeature<Record<string, unknown>>({
    name: "hermes-tools-desktop",
    apiVersion: 1,
    provides: ["hermes-tools-desktop"],
    configSchema: { parse: parseHermesToolsDesktopConfig },
    claims: { tools: [...HERMES_DESKTOP_TOOL_NAMES] },
    init(ctx: FeatureContext<Record<string, unknown>>) {
      const handlers = createHermesDesktopHandlers(deps)
      const tools: Record<string, V1ToolDefinition> = {}
      for (const name of HERMES_DESKTOP_TOOL_NAMES) {
        const schema = HERMES_DESKTOP_SCHEMAS[name]!
        const handler = handlers[name]!
        tools[name] = {
          description: schema.description,
          args: schema.parameters,
          execute: async (args: Record<string, unknown>, toolCtx: { sessionID: string }) =>
            handler(args, { sessionID: toolCtx.sessionID, tool: name, services: ctx.services }),
        }
      }
      ctx.services.set("hermes-tools-desktop", { handlers, schemas: HERMES_DESKTOP_SCHEMAS })
      return { tools }
    },
  })
}
