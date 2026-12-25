// Hermes-parity reimplementation (Nous Research Hermes Agent, MIT).
// Source behavior: `hermes-agent` tools/computer_use/schema.py (15-action
// enum, som|vision|ax capture modes, element/coordinate targeting, cmd/win/
// super modifier aliases), tools/computer_use/backend.py (capture/click/
// drag/scroll/type_text/key/set_value/wait/list_apps/list_windows/
// focus_app, UIElement/CaptureResult/ActionResult),
// tools/computer_use/tool.py (multimodal envelope, screenshot dedup,
// _reject_unsafe/_step_shape_error/_input_target_mismatch/
// _input_target_id_refusal safety gates),
// tools/computer_use/observation.py (resolve_press: dispatchable index only
// for one unambiguous token-bearing control; inventory read-only),
// tools/computer_use/program.py (run_steps program mode verifies expected
// windows independently of input delivery),
// tools/computer_use/permissions.py + doctor.py (doctor schema_version "1",
// exit 0 ok / 1 degraded / 2 missing-or-protocol-error),
// plugins/computer_use/__init__.py (exactly one active provider, bundled
// wins, configured-but-missing fails, no fallback driver),
// plugins/computer_use/cua (cua-driver over MCP stdio — driver layer is
// NOT ported; the honest mapping substitutes the port's Rust/NDJSON engine
// behind ComputerEnginePort, see computer-use.ts).
// W9 rows H834-H844 (S7-C01..C11). Backs W5 dep
// "hermes-computer-service" (computerUse|execute|run).

import { defineFeature, type FeatureContext, type MicroFeature } from "../kernel/micro-feature.ts"
import type { ComputerAction, ComputerEnginePort } from "./computer-use.ts"

export type { ComputerAction, ComputerEnginePort }

export interface HermesComputerUseDeps {
  engine?: ComputerEnginePort
  /** Program-mode availability gate (C07): program schema swaps in when true. */
  programAvailable?: () => boolean
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}
function str(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined
}

export const HERMES_COMPUTER_ACTIONS = [
  "capture", "click", "double_click", "right_click", "middle_click", "drag", "scroll",
  "type", "key", "set_value", "wait", "list_apps", "list_windows", "focus_app", "run_steps",
] as const

export type HermesComputerActionName = (typeof HERMES_COMPUTER_ACTIONS)[number]

export interface HermesUiElement {
  index: number
  label: string
  role: string
  element_token?: string
  app?: string
  window_id?: string
  bounds?: { x: number; y: number; width: number; height: number }
  [key: string]: unknown
}

export interface HermesCaptureResult {
  mode: string
  screenshot?: string
  elements: HermesUiElement[]
  window?: Record<string, unknown>
  _multimodal: boolean
  content: Array<Record<string, unknown>>
  textSummary: string
}

export type HermesComputerResult =
  | { ok: true; [key: string]: unknown }
  | { ok: false; code: string; error: string; [key: string]: unknown }

function refusal(code: string, error: string, extra: Record<string, unknown> = {}): HermesComputerResult {
  return { ok: false, code, error, ...extra }
}

// ---------------------------------------------------------------------------
// Grounding (C03/C04): capture normalization + token resolution
// ---------------------------------------------------------------------------

export function normalizeHermesCapture(output: unknown, mode: string): HermesCaptureResult {
  const record = isRecord(output) ? output : {}
  const rawElements = Array.isArray(record["elements"]) ? record["elements"] : Array.isArray(record["controls"]) ? record["controls"] : []
  const elements: HermesUiElement[] = []
  rawElements.forEach((entry, i) => {
    if (!isRecord(entry)) return
    const label = str(entry["label"]) ?? str(entry["title"]) ?? str(entry["name"]) ?? ""
    const role = str(entry["role"]) ?? str(entry["type"]) ?? "control"
    const token = str(entry["element_token"]) ?? str(entry["elementToken"]) ?? str(entry["id"])
    elements.push({
      index: i + 1,
      label,
      role,
      ...(token !== undefined ? { element_token: token } : {}),
      ...(str(entry["app"]) !== undefined ? { app: str(entry["app"]) } : {}),
      ...(str(entry["window_id"]) !== undefined ? { window_id: str(entry["window_id"]) } : {}),
      ...(isRecord(entry["bounds"]) ? { bounds: entry["bounds"] as HermesUiElement["bounds"] } : {}),
    })
  })
  const screenshot = str(record["screenshot"]) ?? str(record["image"]) ?? str(record["data"])
  const window = isRecord(record["window"]) ? record["window"] : undefined
  const content: Array<Record<string, unknown>> = []
  const lines: string[] = []
  if (mode === "vision" || mode === "som") {
    if (screenshot !== undefined) content.push({ type: "image_url", image_url: { url: screenshot } })
  }
  if (mode === "som" || mode === "ax") {
    for (const el of elements) lines.push(`[${el.index}] ${el.role} "${el.label}"${el.element_token !== undefined ? ` token=${el.element_token}` : ""}`)
    content.push({ type: "text", text: lines.join("\n") })
  }
  return {
    mode,
    ...(screenshot !== undefined ? { screenshot } : {}),
    elements,
    ...(window !== undefined ? { window } : {}),
    _multimodal: screenshot !== undefined,
    content,
    textSummary: lines.join("\n") || (screenshot !== undefined ? "screenshot" : "no elements"),
  }
}

export type HermesPressResolution =
  | { ok: true; element: HermesUiElement; index: number }
  | { ok: false; code: string; error: string }

export function resolveHermesPress(elements: readonly HermesUiElement[], target: { element?: unknown; label?: unknown; role?: unknown }): HermesPressResolution {
  const index = typeof target["element"] === "number" ? target["element"] : undefined
  const label = str(target["label"])
  const role = str(target["role"])
  if (index !== undefined) {
    const el = elements.find((e) => e.index === index)
    if (el === undefined) return { ok: false, code: "computer_element_index_unknown", error: `element index ${index} is not in the latest capture (have 1..${elements.length})` }
    if (el.element_token === undefined || el.element_token === "") {
      return { ok: false, code: "computer_element_token_missing", error: `element [${index}] carries no element_token; index-only press refused (token-bearing controls only)` }
    }
    return { ok: true, element: el, index }
  }
  if (label !== undefined) {
    const hits = elements.filter((e) => e.label === label && (role === undefined || e.role === role) && e.element_token !== undefined && e.element_token !== "")
    if (hits.length === 1) return { ok: true, element: hits[0]!, index: hits[0]!.index }
    if (hits.length === 0) return { ok: false, code: "computer_element_unresolved", error: `no unambiguous token-bearing control with label "${label}"${role !== undefined ? ` and role "${role}"` : ""}` }
    return { ok: false, code: "computer_element_ambiguous", error: `label "${label}" matches ${hits.length} token-bearing controls ([${hits.map((h) => h.index).join(", ")}]); ambiguous press refused` }
  }
  return { ok: false, code: "computer_target_required", error: "press requires an element index or an exact label/role" }
}

export interface HermesNormalizedCoordinate {
  x: number
  y: number
  pixelX: number
  pixelY: number
}

export function normalizeHermesCoordinate(
  coordinate: unknown,
  window: { width: number; height: number } | undefined,
): { ok: true; coordinate: HermesNormalizedCoordinate } | { ok: false; code: string; error: string } {
  if (!Array.isArray(coordinate) || coordinate.length !== 2 || !coordinate.every((v) => typeof v === "number" && Number.isFinite(v))) {
    return { ok: false, code: "computer_coordinate_invalid", error: "coordinate must be [x, y] finite numbers (captured-window pixels)" }
  }
  const [x, y] = coordinate as [number, number]
  if (x < 0 || y < 0) return { ok: false, code: "computer_coordinate_invalid", error: "coordinate values must be >= 0" }
  if (window !== undefined && (x >= window.width || y >= window.height)) {
    return { ok: false, code: "computer_coordinate_out_of_window", error: `coordinate [${x}, ${y}] is outside captured window ${window.width}x${window.height}` }
  }
  return {
    ok: true,
    coordinate: {
      x: window !== undefined ? x / window.width : x,
      y: window !== undefined ? y / window.height : y,
      pixelX: x,
      pixelY: y,
    },
  }
}

export function normalizeHermesModifiers(modifiers: unknown): string[] {
  if (!Array.isArray(modifiers)) return []
  const out: string[] = []
  for (const raw of modifiers) {
    if (typeof raw !== "string") continue
    const m = raw.toLowerCase()
    if (m === "cmd" || m === "command" || m === "meta") out.push("meta")
    else if (m === "win" || m === "super" || m === "windows") out.push("super")
    else if (m === "ctrl" || m === "control") out.push("control")
    else if (m === "alt" || m === "option") out.push("alt")
    else if (m === "shift") out.push("shift")
    else out.push(m)
  }
  return [...new Set(out)]
}

// ---------------------------------------------------------------------------
// Safety gates (C09): shape + unsafe + target mismatch
// ---------------------------------------------------------------------------

const INPUT_ACTIONS = new Set(["click", "double_click", "right_click", "middle_click", "drag", "scroll", "type", "key", "set_value"])

export function validateHermesComputerStep(args: Record<string, unknown>): HermesComputerResult | { ok: true } {
  const action = str(args["action"])
  if (action === undefined || !(HERMES_COMPUTER_ACTIONS as readonly string[]).includes(action)) {
    return refusal("computer_action_unknown", `unknown computer_use action '${action ?? ""}' (expected one of ${HERMES_COMPUTER_ACTIONS.join("|")})`, {})
  }
  if (action === "click" || action === "double_click" || action === "right_click" || action === "middle_click") {
    const hasElement = typeof args["element"] === "number" || str(args["label"]) !== undefined
    const hasCoord = Array.isArray(args["coordinate"])
    if (!hasElement && !hasCoord) return refusal("computer_step_shape_invalid", `${action} requires an element target (from the latest som capture) or a [x,y] coordinate`, {})
  }
  if (action === "drag") {
    const fromOk = typeof args["from_element"] === "number" || Array.isArray(args["from_coordinate"])
    const toOk = typeof args["to_element"] === "number" || Array.isArray(args["to_coordinate"])
    if (!fromOk || !toOk) return refusal("computer_step_shape_invalid", "drag requires from_element/from_coordinate and to_element/to_coordinate", {})
  }
  if (action === "type" && typeof args["text"] !== "string") return refusal("computer_step_shape_invalid", "type requires a text string", {})
  if (action === "key" && !Array.isArray(args["keys"])) return refusal("computer_step_shape_invalid", "key requires a keys array", {})
  if (action === "set_value" && typeof args["value"] !== "string") return refusal("computer_step_shape_invalid", "set_value requires a value string", {})
  if (action === "wait") {
    const seconds = args["seconds"]
    if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 0 || seconds > 30) {
      return refusal("computer_step_shape_invalid", "wait requires seconds within 0..30", {})
    }
  }
  return { ok: true }
}

export function checkHermesInputTargetMismatch(
  args: Record<string, unknown>,
  lastCapture: HermesCaptureResult | undefined,
): HermesComputerResult | { ok: true } {
  const action = str(args["action"]) ?? ""
  if (!INPUT_ACTIONS.has(action)) return { ok: true }
  const captureApp = str(args["app"]) ?? (lastCapture?.window !== undefined ? str(lastCapture.window["app"]) : undefined)
  if (typeof args["element"] === "number" && lastCapture !== undefined) {
    const el = lastCapture.elements.find((e) => e.index === args["element"])
    if (el !== undefined && captureApp !== undefined && el.app !== undefined && el.app !== captureApp) {
      return refusal("computer_input_target_mismatch", `input target element [${el.index}] belongs to app '${el.app}', not captured app '${captureApp}'`, {})
    }
    if (el !== undefined && (el.element_token === undefined || el.element_token === "")) {
      return refusal("computer_input_target_id_refusal", `element [${el.index}] has no element_token; input-target id refused`, {})
    }
  }
  return { ok: true }
}

// ---------------------------------------------------------------------------
// Doctor (C08) + provider discovery (C10)
// ---------------------------------------------------------------------------

export function hermesComputerDoctorVerdict(probe: { available: boolean; reason?: string }): { schema_version: "1"; exit: 0 | 1 | 2; status: string; reason?: string } {
  if (probe.available) return { schema_version: "1", exit: 0, status: "ok" }
  return { schema_version: "1", exit: 2, status: "missing-or-protocol-error", ...(probe.reason !== undefined ? { reason: probe.reason } : {}) }
}

export function selectHermesComputerProvider(
  configured: string,
  registered: readonly string[],
): { ok: true; provider: string; driver: string } | { ok: false; code: string; error: string } {
  // Bundled provider wins; the cua-driver transport itself is not ported:
  // the port-engine substitutes behind the same ComputerEnginePort surface.
  const available = new Set(registered)
  if (!available.has(configured)) {
    return { ok: false, code: "computer_provider_missing", error: `configured computer provider '${configured}' is not registered (available: ${[...available].join(", ") || "none"}); no fallback driver exists` }
  }
  return { ok: true, provider: configured, driver: configured === "cua" ? "port-engine-substituted" : configured }
}

// ---------------------------------------------------------------------------
// Service: translation onto the engine substrate
// ---------------------------------------------------------------------------

export function createHermesComputerUseService(deps: HermesComputerUseDeps = {}) {
  let lastCapture: HermesCaptureResult | undefined
  let lastCaptureKey = ""
  const userConfirmed = (args: Record<string, unknown>): boolean => args["__userConfirmed"] === true || args["userConfirmed"] === true || args["confirmed"] === true

  function engineOrRefusal(): ComputerEnginePort | HermesComputerResult {
    if (deps.engine === undefined) {
      return refusal("hermes_computer_use_service_missing", "computer_use requires the injected computer engine dep 'hermes-computer-engine'; none was provided", { missingDep: "hermes-computer-engine" })
    }
    return deps.engine
  }

  function toEngineAction(args: Record<string, unknown>): Record<string, unknown> {
    const action = str(args["action"]) ?? ""
    const out: Record<string, unknown> = { action }
    for (const key of ["mode", "app", "pid", "window_id", "element", "coordinate", "button", "direction", "amount", "value", "text", "keys", "seconds", "raise_window"]) {
      if (args[key] !== undefined) out[key] = args[key]
    }
    const modifiers = normalizeHermesModifiers(args["modifiers"])
    if (modifiers.length > 0) out["modifiers"] = modifiers
    if (action === "capture") out["mode"] = str(args["mode"]) ?? "som"
    return out
  }

  async function runEngine(engine: ComputerEnginePort, args: Record<string, unknown>): Promise<HermesComputerResult> {
    const shaped = validateHermesComputerStep(args)
    if (!shaped.ok) return shaped
    const mismatch = checkHermesInputTargetMismatch(args, lastCapture)
    if (!mismatch.ok) return mismatch
    const action = str(args["action"]) ?? ""
    // Grounding gate: element-targeted input needs a token-bearing latest capture.
    if ((typeof args["element"] === "number" || str(args["label"]) !== undefined) && INPUT_ACTIONS.has(action)) {
      if (lastCapture === undefined) {
        return refusal("computer_no_capture_grounding", "element-targeted input requires a preceding capture (som) in this session; capture first", {})
      }
      const resolved = resolveHermesPress(lastCapture.elements, { element: args["element"], label: args["label"], role: args["role"] })
      if (!resolved.ok) return refusal(resolved.code, resolved.error)
    }
    if (Array.isArray(args["coordinate"]) && lastCapture?.window !== undefined) {
      const w = lastCapture.window
      const width = typeof w["width"] === "number" ? (w["width"] as number) : undefined
      const height = typeof w["height"] === "number" ? (w["height"] as number) : undefined
      if (width !== undefined && height !== undefined) {
        const norm = normalizeHermesCoordinate(args["coordinate"], { width, height })
        if (!norm.ok) return refusal(norm.code, norm.error)
      }
    }
    try {
      const result = await engine.run(toEngineAction(args) as ComputerAction)
      if (!result.ok) return refusal("computer_engine_failed", result.error ?? "computer engine reported failure", {})
      return { ok: true, action, output: result.output }
    } catch (err) {
      return refusal("computer_engine_failed", err instanceof Error ? err.message : String(err), {})
    }
  }

  async function computerUse(args: Record<string, unknown>): Promise<HermesComputerResult> {
    if (deps.engine === undefined) {
      return refusal("hermes_computer_use_service_missing", "computer_use requires the injected computer engine dep 'hermes-computer-engine'; none was provided", { missingDep: "hermes-computer-engine" })
    }
    const engine: ComputerEnginePort = deps.engine
    const action = str(args["action"])
    if (action === undefined) return refusal("computer_action_required", "computer_use requires an action", {})

    if (action === "capture") {
      const shaped = validateHermesComputerStep(args)
      if (!shaped.ok) return shaped
      const mode = str(args["mode"]) ?? "som"
      try {
        const result = await engine.run(toEngineAction(args) as ComputerAction)
        if (!result.ok) return refusal("computer_engine_failed", result.error ?? "capture failed at engine", {})
        const capture = normalizeHermesCapture(result.output, mode)
        const key = JSON.stringify({ mode, app: args["app"], pid: args["pid"], window_id: args["window_id"] })
        const deduped = key === lastCaptureKey && lastCapture !== undefined
        lastCapture = capture
        lastCaptureKey = key
        return { ok: true, action: "capture", mode, deduped, capture, _multimodal: capture._multimodal, content: capture.content, textSummary: capture.textSummary, elements: capture.elements }
      } catch (err) {
        return refusal("computer_engine_failed", err instanceof Error ? err.message : String(err), {})
      }
    }

    if (action === "run_steps") {
      const steps = Array.isArray(args["steps"]) ? args["steps"] : []
      if (steps.length === 0) return refusal("computer_step_shape_invalid", "run_steps requires a non-empty steps array", {})
      if (INPUT_ACTIONS.has("run_steps") === false && steps.some((s) => isRecord(s) && INPUT_ACTIONS.has(str(s["action"]) ?? "")) && !userConfirmed(args) && args["autoApproved"] !== true) {
        // Capture is free; input steps require approval unless auto-approved.
        return refusal("computer_approval_required", "run_steps containing input actions requires approval (__userConfirmed) unless auto-approved", {})
      }
      const results: unknown[] = []
      for (let i = 0; i < steps.length; i += 1) {
        const step = steps[i]
        if (!isRecord(step)) return refusal("computer_step_shape_invalid", `run_steps step ${i} is not an object`, { step: i })
        const outcome = await runEngine(engine, step)
        results.push(outcome)
        if (!outcome.ok) return { ...outcome, step: i, results }
      }
      // Program verification (C07): inventory is re-read independently of input delivery.
      let verified: boolean | undefined
      const expected = Array.isArray(args["expected_windows"]) ? args["expected_windows"] : undefined
      if (expected !== undefined) {
        const inv = await engine.run({ action: "list_windows" } as ComputerAction).catch(() => ({ ok: false, output: undefined }) as { ok: boolean; output?: unknown })
        const titles = isRecord(inv.output) && Array.isArray(inv.output["windows"]) ? inv.output["windows"] : []
        verified = (expected as unknown[]).every((name) => titles.some((t: unknown) => isRecord(t) && (str(t["title"]) === name || str(t["app"]) === name)))
      }
      return { ok: true, action: "run_steps", results, ...(verified !== undefined ? { verified } : {}) }
    }

    if (INPUT_ACTIONS.has(action) && !userConfirmed(args) && args["autoApproved"] !== true && str(args["delivery_mode"]) !== "background") {
      // Background-first ladder: capture is free; inputs gate at approval unless auto-approved.
      // Foreground input without confirmation is refused here; background delivery is the engine's call.
      return refusal("computer_approval_required", `${action} is an input action and requires approval (__userConfirmed=true) or auto-approved delivery`, {})
    }
    return runEngine(engine, args)
  }

  function engineOrRefusalGuard(): ComputerEnginePort | HermesComputerResult {
    return engineOrRefusal()
  }

  async function doctor(): Promise<Record<string, unknown>> {
    if (deps.engine === undefined) {
      return { schema_version: "1", exit: 2, status: "missing-or-protocol-error", reason: "hermes-computer-engine dep missing" }
    }
    const probe = await deps.engine.probe()
    return { ...hermesComputerDoctorVerdict(probe), available: probe.available, ...(probe.path !== undefined ? { path: probe.path } : {}), ...(probe.version !== undefined ? { version: probe.version } : {}) }
  }

  function programSchema(): Record<string, unknown> | null {
    if (deps.programAvailable !== undefined && deps.programAvailable()) {
      return { program: true, steps: { type: "array", items: { type: "object" } }, note: "program-first schema: desktop programs run as validated step sequences with independent inventory verification" }
    }
    return null
  }

  return { computerUse, execute: computerUse, run: computerUse, doctor, programSchema, lastCapture: () => lastCapture }
}

export type HermesComputerUseService = ReturnType<typeof createHermesComputerUseService>

export function parseHermesComputerUseConfig(input: unknown): Record<string, unknown> {
  if (input !== null && typeof input === "object" && !Array.isArray(input)) return input as Record<string, unknown>
  return {}
}

/** Services-only microlith: claims zero tools. Backs the W5 computer_use dep. */
export function createHermesComputerUseFeature(deps: HermesComputerUseDeps = {}): MicroFeature<Record<string, unknown>> {
  return defineFeature<Record<string, unknown>>({
    name: "hermes-computer-use",
    apiVersion: 1,
    provides: ["hermes-computer-use"],
    configSchema: { parse: parseHermesComputerUseConfig },
    init(ctx: FeatureContext<Record<string, unknown>>) {
      ctx.services.set("hermes-computer-service", createHermesComputerUseService(deps))
      ctx.log("hermes-computer-use ready", { actions: HERMES_COMPUTER_ACTIONS.length })
      return {}
    },
  })
}
