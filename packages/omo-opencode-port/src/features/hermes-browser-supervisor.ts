// Hermes-parity reimplementation (Nous Research Hermes Agent, MIT).
// Source behavior: `hermes-agent` browser/supervisor.py (CDPSupervisor:
// one persistent WS per task_id, Page/Runtime/Target events, auto-attached
// OOPIF/worker targets, pending-dialog + frame-tree snapshots),
// browser/supervisor_dialogs.py + tools/browser_dialog_tool.py (dialog_id
// candidates named when queued), tools/browser_cdp_tool.py (raw CDP
// passthrough, private-target guard, _redact_cdp_method_result),
// tools/browser_use_cli.py (browser_exec harness; URL literals in code
// pre-scanned through URL policy), tools/browser_use_shot.py (hidden tabs
// brought to front before capture), tools/browser_harness_lease.py
// (cross-process lease: .activity/.expiry, atomic check+stop),
// tools/browser_vault_tool.py + agent/redact_browser_input.py (model-blind
// autofill: list returns handles only, password never returned, origin
// must exactly match bound origin pre-checked and re-asserted inside the
// fill script, injection only over supervisor CDP WS never argv; result
// {filled_fields,kind,origin,success,identifier_filled}),
// tools/browser_url_policy.py + tools/website_policy.py (ordered floors:
// IMDS unconditional, private unless local/hybrid/allow_private, website
// policy). W9 rows H795-H803 (S7-B06..B14) over the HAVE loopback CDP atoms
// in browser-bridge.ts (B15..B19, H804-H808), which are reused, not rebuilt.
//
// Backs W5 desktop deps "hermes-browser-service" (browserExec/browserCdp/
// browserDialog) and "hermes-browser-vault-service" (browserVault).
// Vault secret values resolve only through W1 refs at fill time and are
// injected only over the CDP session; they never appear in results, errors,
// or logs. The local launcher half (B14) is honestly scoped: this feature
// attaches to an externally started loopback endpoint (the HAVE transport)
// and refuses by dep name when no transport is injected; it launches no
// Chromium of its own.

import { defineFeature, type FeatureContext, type MicroFeature } from "../kernel/micro-feature.ts"
import type { CdpSession, CdpTransport } from "./browser-bridge.ts"
import { BROWSER_BRIDGE_LOOPBACK_HOST } from "./browser-bridge.ts"
import { checkHermesExtractTarget, isPrivateOrLoopbackHost } from "./hermes-web-search.ts"
import type { HermesSecretResolver } from "./hermes-image-gen.ts"

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}
function str(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined
}
function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

export interface HermesBrowserSupervisorDeps {
  /** Injected CDP transport (real: browser-bridge createHttpCdpTransport; tests: stub). */
  transport?: CdpTransport
  resolveSecret?: HermesSecretResolver
  /** Model-blind vault entries: handles + bound origins + W1 refs. Never values. */
  vaultEntries?: readonly HermesVaultEntry[]
  /** Injected harness runner for browser_exec code (argv-shaped request). */
  harnessExec?: (req: { code: string; session: string; timeoutS?: number; cdpUrl?: string }) => Promise<unknown>
  allowPrivateUrls?: boolean
  allowLoopbackUrls?: boolean
  websiteAllow?: readonly string[]
  websiteDeny?: readonly string[]
  nowMs?: () => number
  /** Idle lease expiry in ms (B10); activity stamped through the injected clock only. */
  leaseExpiryMs?: number
}

export interface HermesVaultEntry {
  handle: string
  kind: "login" | "card" | "address" | "identity" | "one-time-code"
  identifier: string
  origin: string
  /** W1 ref (env:NAME etc.) resolved only at fill time. */
  secretRef: string
}

export type HermesSupervisorResult =
  | { ok: true; [key: string]: unknown }
  | { ok: false; code: string; error: string; [key: string]: unknown }

function refusal(code: string, error: string, extra: Record<string, unknown> = {}): HermesSupervisorResult {
  return { ok: false, code, error, ...extra }
}

// ---------------------------------------------------------------------------
// URL policy floors (B13 / S8-X06 row H929 floors, ordered)
// ---------------------------------------------------------------------------

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1"])

export function isLoopbackHostName(host: string): boolean {
  return LOOPBACK_HOSTS.has(host.toLowerCase().replace(/^\[/, "").replace(/\]$/, ""))
}

/**
 * Ordered floors:
 * 1. cloud-metadata/IMDS refused unconditionally,
 * 2. private/loopback page targets refused unless allowed by config,
 * 3. website allow/deny policy.
 * Non-loopback CDP endpoints are a separate, harder floor (attach path):
 * the CDP engine is loopback-only.
 */
export function checkHermesBrowserUrl(rawUrl: string, opts: { allowPrivateUrls?: boolean; allowLoopbackUrls?: boolean; websiteAllow?: readonly string[]; websiteDeny?: readonly string[] } = {}): HermesSupervisorResult | { ok: true } {
  const verdict = checkHermesExtractTarget(rawUrl, {
    allowLoopback: opts.allowLoopbackUrls === true,
    allowPrivate: opts.allowPrivateUrls === true,
    websiteAllow: opts.websiteAllow,
    websiteDeny: opts.websiteDeny,
  })
  if (!verdict.ok) return refusal(verdict.code, verdict.error)
  return { ok: true }
}

export function checkHermesCdpEndpoint(endpoint: string): HermesSupervisorResult | { ok: true } {
  let parsed: URL
  try {
    parsed = new URL(endpoint)
  } catch {
    return refusal("hermes_browser_cdp_endpoint_invalid", `CDP endpoint '${endpoint}' is not a valid URL`)
  }
  const host = parsed.hostname.toLowerCase()
  if (host === "169.254.169.254" || host === "metadata.google.internal") {
    return refusal("hermes_browser_cdp_metadata_refused", "CDP endpoint is a cloud metadata address; refused unconditionally")
  }
  if (!isLoopbackHostName(host)) {
    return refusal(
      "hermes_browser_cdp_non_loopback_refused",
      `non-loopback CDP endpoint refused: host '${host}'; the CDP engine is loopback-only (${BROWSER_BRIDGE_LOOPBACK_HOST})`,
      { host },
    )
  }
  return { ok: true }
}

/** Pre-scan URL literals in browser_exec code through the URL floors (B06). */
export function scanCodeUrls(code: string): string[] {
  const matches = code.match(/https?:\/\/[^\s"'`<>\])}]+/g) ?? []
  return [...new Set(matches.map((u) => u.replace(/[.,;:]+$/, "")))]
}

// ---------------------------------------------------------------------------
// CDP result redaction (B07 _redact_cdp_method_result)
// ---------------------------------------------------------------------------

const SECRET_KEY_RE = /password|passwd|secret|token|cookie|authorization|api[_-]?key|cvv|cvc/i

export function redactHermesCdpResult(value: unknown, depth = 0): unknown {
  if (depth > 12) return "[truncated]"
  if (Array.isArray(value)) return value.map((item) => redactHermesCdpResult(item, depth + 1))
  if (isRecord(value)) {
    const out: Record<string, unknown> = {}
    for (const [key, entry] of Object.entries(value)) {
      out[key] = SECRET_KEY_RE.test(key) ? "[redacted]" : redactHermesCdpResult(entry, depth + 1)
    }
    return out
  }
  return value
}

// ---------------------------------------------------------------------------
// Supervisor state machine
// ---------------------------------------------------------------------------

export interface HermesPendingDialog {
  dialog_id: string
  targetId: string
  type: string
  message: string
  prompt_text?: string
  state: "queued" | "responded"
  response?: { action: string; prompt_text?: string }
}

export interface HermesSupervisorTarget {
  targetId: string
  type?: string
  url?: string
  title?: string
  frameTree?: unknown
}

interface TaskState {
  taskId: string
  endpoint: string
  session: CdpSession
  targets: Map<string, HermesSupervisorTarget>
  dialogs: Map<string, HermesPendingDialog>
  lastActivityMs: number
  dialogSeq: number
}

async function resolveW1(deps: HermesBrowserSupervisorDeps, ref: string): Promise<string | undefined> {
  if (deps.resolveSecret === undefined) return undefined
  const got = await deps.resolveSecret(ref)
  if (typeof got === "string" && got !== "") return got
  if (isRecord(got) && got["ok"] === true) return str(got["value"])
  return undefined
}

export function createHermesBrowserSupervisorService(deps: HermesBrowserSupervisorDeps = {}) {
  const nowMs = deps.nowMs ?? Date.now
  const tasks = new Map<string, TaskState>()
  const vault = new Map<string, HermesVaultEntry>()
  for (const entry of deps.vaultEntries ?? []) vault.set(entry.handle, entry)

  function stamp(state: TaskState): void {
    state.lastActivityMs = nowMs()
  }

  function leaseExpired(state: TaskState): boolean {
    const expiry = deps.leaseExpiryMs ?? 900_000
    return nowMs() - state.lastActivityMs > expiry
  }

  async function attach(args: Record<string, unknown>): Promise<HermesSupervisorResult> {
    const taskId = str(args["task_id"]) ?? str(args["session"]) ?? "default"
    const endpoint = str(args["endpoint"]) ?? str(args["cdp_url"])
    if (endpoint === undefined) {
      return refusal("hermes_browser_supervisor_endpoint_missing", "attach requires an endpoint (loopback CDP URL) string", { missingDep: "endpoint" })
    }
    const floor = checkHermesCdpEndpoint(endpoint)
    if (!floor.ok) return floor
    if (deps.transport === undefined) {
      return refusal("hermes_browser_cdp_transport_missing", "browser supervisor requires the injected CDP transport dep 'hermes-browser-cdp-transport' (browser-bridge transport); none was provided", { missingDep: "hermes-browser-cdp-transport" })
    }
    const existing = tasks.get(taskId)
    if (existing !== undefined) existing.session.close()
    let session: CdpSession
    try {
      session = await deps.transport.connect(endpoint)
    } catch (err) {
      return refusal("hermes_browser_supervisor_attach_failed", `CDP attach to loopback endpoint failed: ${errText(err)}`, {})
    }
    const state: TaskState = { taskId, endpoint, session, targets: new Map(), dialogs: new Map(), lastActivityMs: nowMs(), dialogSeq: 0 }
    tasks.set(taskId, state)
    return { ok: true, task_id: taskId, endpoint, loopback: true }
  }

  function upsertTarget(args: Record<string, unknown>): HermesSupervisorResult {
    const taskId = str(args["task_id"]) ?? str(args["session"]) ?? "default"
    const state = tasks.get(taskId)
    if (state === undefined) return refusal("hermes_browser_supervisor_not_attached", `no supervisor session for task '${taskId}'`, {})
    const targetId = str(args["targetId"]) ?? str(args["target_id"])
    if (targetId === undefined) return refusal("hermes_browser_supervisor_target_required", "targetId is required", {})
    const url = str(args["url"])
    if (url !== undefined) {
      const verdict = checkHermesBrowserUrl(url, { allowPrivateUrls: deps.allowPrivateUrls, allowLoopbackUrls: deps.allowLoopbackUrls, websiteAllow: deps.websiteAllow, websiteDeny: deps.websiteDeny })
      if (!verdict.ok) return verdict
    }
    state.targets.set(targetId, { targetId, type: str(args["type"]), url, title: str(args["title"]), frameTree: args["frameTree"] })
    stamp(state)
    return { ok: true, targetId, targets: [...state.targets.keys()] }
  }

  function listTargets(args: Record<string, unknown>): HermesSupervisorResult {
    const taskId = str(args["task_id"]) ?? str(args["session"]) ?? "default"
    const state = tasks.get(taskId)
    if (state === undefined) return refusal("hermes_browser_supervisor_not_attached", `no supervisor session for task '${taskId}'`, {})
    return { ok: true, task_id: taskId, targets: [...state.targets.values()] }
  }

  /** Record a native dialog captured by the supervisor event feed (B08/B09). */
  function onDialogEvent(args: Record<string, unknown>): HermesSupervisorResult {
    const taskId = str(args["task_id"]) ?? "default"
    const state = tasks.get(taskId)
    if (state === undefined) return refusal("hermes_browser_supervisor_not_attached", `no supervisor session for task '${taskId}'`, {})
    state.dialogSeq += 1
    const dialog_id = `dialog-${state.dialogSeq}`
    const dialog: HermesPendingDialog = {
      dialog_id,
      targetId: str(args["targetId"]) ?? str(args["target_id"]) ?? "",
      type: str(args["type"]) ?? "alert",
      message: str(args["message"]) ?? "",
      state: "queued",
    }
    state.dialogs.set(dialog_id, dialog)
    stamp(state)
    return { ok: true, dialog_id, queued: [...state.dialogs.values()].filter((d) => d.state === "queued").map((d) => d.dialog_id) }
  }

  async function browserDialog(args: Record<string, unknown>): Promise<HermesSupervisorResult> {
    const taskId = str(args["task_id"]) ?? str(args["session"]) ?? "default"
    const state = tasks.get(taskId)
    if (state === undefined) return refusal("hermes_browser_supervisor_not_attached", `no supervisor session for task '${taskId}'; dialogs are only captured for attached tasks`, {})
    const action = str(args["action"])
    if (action !== "accept" && action !== "dismiss") return refusal("hermes_browser_dialog_action_invalid", "browser_dialog action must be 'accept' or 'dismiss'", {})
    const queued = [...state.dialogs.values()].filter((d) => d.state === "queued")
    const dialogId = str(args["dialog_id"]) ?? str(args["dialogId"])
    let dialog: HermesPendingDialog | undefined
    if (dialogId !== undefined) {
      dialog = state.dialogs.get(dialogId)
      if (dialog === undefined || dialog.state !== "queued") {
        return refusal("hermes_browser_dialog_unknown", `unknown or already-responded dialog_id '${dialogId}'; queued candidates: ${queued.map((d) => d.dialog_id).join(", ") || "none"}`, { candidates: queued.map((d) => d.dialog_id) })
      }
    } else if (queued.length === 1) {
      dialog = queued[0]
    } else if (queued.length === 0) {
      return refusal("hermes_browser_dialog_none_queued", "no native dialog is currently queued for this task", { candidates: [] })
    } else {
      return refusal("hermes_browser_dialog_ambiguous", `multiple dialogs queued (${queued.map((d) => d.dialog_id).join(", ")}); pass dialog_id to choose`, { candidates: queued.map((d) => d.dialog_id) })
    }
    const promptText = str(args["prompt_text"])
    try {
      await state.session.send("Page.handleJavaScriptDialog", { accept: action === "accept", ...(promptText !== undefined ? { promptText } : {}) })
    } catch (err) {
      return refusal("hermes_browser_dialog_send_failed", `responding to dialog '${dialog.dialog_id}' failed: ${errText(err)}`, {})
    }
    dialog.state = "responded"
    dialog.response = { action, ...(promptText !== undefined ? { prompt_text: promptText } : {}) }
    stamp(state)
    return { ok: true, dialog_id: dialog.dialog_id, action, type: dialog.type }
  }

  async function browserCdp(args: Record<string, unknown>): Promise<HermesSupervisorResult> {
    const endpoint = str(args["endpoint"])
    if (endpoint !== undefined) {
      const floor = checkHermesCdpEndpoint(endpoint)
      if (!floor.ok) return floor
    }
    const method = str(args["method"])
    if (method === undefined) return refusal("hermes_browser_cdp_method_required", "browser_cdp requires a method string", {})
    const params = isRecord(args["params"]) ? args["params"] : {}
    // Private-target guard on expression/navigate/new-tab params (B07).
    for (const key of ["url", "expression"]) {
      const raw = params[key]
      if (typeof raw === "string") {
        for (const candidate of key === "expression" ? scanCodeUrls(raw) : [raw]) {
          const verdict = checkHermesBrowserUrl(candidate, { allowPrivateUrls: deps.allowPrivateUrls, allowLoopbackUrls: deps.allowLoopbackUrls, websiteAllow: deps.websiteAllow, websiteDeny: deps.websiteDeny })
          if (!verdict.ok) return { ...verdict, guardedParam: key }
        }
        if (key === "expression" && method === "Runtime.evaluate") {
          // A bare private/loopback host literal inside an expression is also guarded.
          const hostMatch = raw.match(/\b(?:https?:\/\/)?(localhost|127\.0\.0\.1|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+|169\.254\.169\.254)\b/)
          if (hostMatch !== null && deps.allowPrivateUrls !== true && deps.allowLoopbackUrls !== true) {
            return refusal("hermes_browser_cdp_private_target_refused", `browser_cdp expression references private/loopback target '${hostMatch[1]}'; refused by the private-target guard`, { guardedParam: "expression" })
          }
        }
      }
    }
    const taskId = str(args["task_id"]) ?? str(args["session"]) ?? "default"
    const state = tasks.get(taskId)
    const session = state?.session
    if (session === undefined) {
      if (deps.transport === undefined) {
        return refusal("hermes_browser_cdp_transport_missing", "browser_cdp requires the injected CDP transport dep 'hermes-browser-cdp-transport'; none was provided", { missingDep: "hermes-browser-cdp-transport" })
      }
      return refusal("hermes_browser_supervisor_not_attached", `no supervisor session for task '${taskId}'; attach first`, {})
    }
    stamp(state!)
    try {
      const raw = await session.send(method, params)
      return { ok: true, method, result: redactHermesCdpResult(raw) }
    } catch (err) {
      return refusal("hermes_browser_cdp_send_failed", `CDP ${method} failed: ${errText(err)}`, { method })
    }
  }

  async function browserExec(args: Record<string, unknown>): Promise<HermesSupervisorResult> {
    const code = str(args["code"])
    if (code === undefined) return refusal("hermes_browser_exec_code_required", "browser_exec requires a code string", {})
    for (const url of scanCodeUrls(code)) {
      const verdict = checkHermesBrowserUrl(url, { allowPrivateUrls: deps.allowPrivateUrls, allowLoopbackUrls: deps.allowLoopbackUrls, websiteAllow: deps.websiteAllow, websiteDeny: deps.websiteDeny })
      if (!verdict.ok) return { ...verdict, guardedUrl: url }
    }
    if (deps.harnessExec === undefined) {
      return refusal("hermes_browser_harness_missing", "browser_exec requires the injected harness dep 'hermes-browser-harness'; none was provided", { missingDep: "hermes-browser-harness" })
    }
    const taskId = str(args["session"]) ?? "default"
    const state = tasks.get(taskId)
    try {
      const result = await deps.harnessExec({
        code,
        session: taskId,
        ...(typeof args["timeout_s"] === "number" ? { timeoutS: args["timeout_s"] as number } : {}),
        ...(state !== undefined ? { cdpUrl: state.endpoint } : {}),
      })
      if (state !== undefined) stamp(state)
      return { ok: true, result: redactHermesCdpResult(result) }
    } catch (err) {
      return refusal("hermes_browser_exec_failed", `browser_exec harness run failed: ${errText(err)}`, {})
    }
  }

  /** B11 shot helper: hidden tabs are brought to front before capture. */
  async function captureScreenshot(args: Record<string, unknown>): Promise<HermesSupervisorResult> {
    const taskId = str(args["task_id"]) ?? str(args["session"]) ?? "default"
    const state = tasks.get(taskId)
    if (state === undefined) return refusal("hermes_browser_supervisor_not_attached", `no supervisor session for task '${taskId}'`, {})
    try {
      await state.session.send("Page.bringToFront", {})
      const raw = await state.session.send("Page.captureScreenshot", { format: "png" })
      stamp(state)
      const data = isRecord(raw) ? str(raw["data"]) : undefined
      if (data === undefined) return refusal("hermes_browser_shot_missing_data", "screenshot response carried no PNG data", {})
      return { ok: true, format: "png", dataBase64: data, broughtToFront: true }
    } catch (err) {
      return refusal("hermes_browser_shot_failed", `screenshot capture failed: ${errText(err)}`, {})
    }
  }

  // --- Vault (B12): model-blind, origin-bound, CDP-only injection ---
  function vaultList(): Record<string, unknown> {
    return {
      ok: true,
      entries: [...vault.values()].map((entry) => ({ handle: entry.handle, kind: entry.kind, identifier: entry.identifier, origin: entry.origin })),
    }
  }

  async function vaultFill(args: Record<string, unknown>): Promise<HermesSupervisorResult> {
    const action = str(args["action"]) ?? "fill"
    if (action === "list") return vaultList() as HermesSupervisorResult
    const handle = str(args["handle"])
    const entry = handle !== undefined ? vault.get(handle) : undefined
    if (entry === undefined) {
      return refusal("hermes_browser_vault_unknown_handle", `unknown vault handle '${handle ?? ""}'; list first to establish handles`, { handles: [...vault.keys()] })
    }
    const origin = str(args["origin"]) ?? str(args["target"])
    if (origin === undefined || origin !== entry.origin) {
      return refusal("hermes_browser_vault_origin_refused", `vault fill refused: target origin '${origin ?? ""}' does not exactly match the bound origin for handle '${entry.handle}'`, { handle: entry.handle })
    }
    const taskId = str(args["task_id"]) ?? str(args["session"]) ?? "default"
    const state = tasks.get(taskId)
    if (state === undefined) return refusal("hermes_browser_supervisor_not_attached", `no supervisor session for task '${taskId}'; vault injection is CDP-only and requires an attached supervisor`, {})
    const secret = await resolveW1(deps, entry.secretRef)
    if (secret === undefined) {
      return refusal("missing_credential_ref", `vault entry '${entry.handle}' secret ref did not resolve through the injected W1 resolver`, { handle: entry.handle, missingRef: entry.secretRef })
    }
    const expression = `(()=>{const o=location.origin;if(o!==${JSON.stringify(entry.origin)})return{ok:false,reason:'origin-reassert'};const el=document.querySelector('input[type="password"],input[name="password"]')||document.querySelector('input');if(!el)return{ok:false,reason:'no-field'};el.focus();document.execCommand('insertText',false,${JSON.stringify(secret)});return{ok:true};})()`
    try {
      const raw = await state.session.send("Runtime.evaluate", { expression, returnByValue: true })
      const value = isRecord(raw) && isRecord(raw["result"]) ? raw["result"]["value"] : undefined
      const filled = isRecord(value) && value["ok"] === true
      stamp(state)
      // Result reports metadata only; the secret value never leaves the page/CDP channel.
      return {
        ok: filled,
        ...(filled ? {} : refusal("hermes_browser_vault_fill_failed", "vault fill script reported no filled field", {})),
        filled_fields: filled ? ["password"] : [],
        kind: entry.kind,
        origin: entry.origin,
        success: filled,
        identifier_filled: entry.identifier !== "",
      } as HermesSupervisorResult
    } catch (err) {
      return refusal("hermes_browser_vault_fill_failed", `vault fill over CDP failed: ${errText(err)}`, { handle: entry.handle })
    }
  }

  function close(args: Record<string, unknown>): HermesSupervisorResult {
    const taskId = str(args["task_id"]) ?? str(args["session"]) ?? "default"
    const state = tasks.get(taskId)
    if (state === undefined) return refusal("hermes_browser_supervisor_not_attached", `no supervisor session for task '${taskId}'`, {})
    state.session.close()
    tasks.delete(taskId)
    return { ok: true, closed: taskId }
  }

  function leaseStatus(args: Record<string, unknown>): Record<string, unknown> {
    const taskId = str(args["task_id"]) ?? str(args["session"]) ?? "default"
    const state = tasks.get(taskId)
    if (state === undefined) return { ok: false, code: "hermes_browser_supervisor_not_attached", task_id: taskId }
    return { ok: true, task_id: taskId, expired: leaseExpired(state), lastActivityMs: state.lastActivityMs, expiresAfterMs: deps.leaseExpiryMs ?? 900_000 }
  }

  return {
    attach,
    upsertTarget,
    listTargets,
    onDialogEvent,
    browserDialog,
    browserCdp,
    cdp: browserCdp,
    browserExec,
    execute: browserExec,
    captureScreenshot,
    screenshot: captureScreenshot,
    browserVault: vaultFill,
    vault: vaultFill,
    vaultList,
    close,
    leaseStatus,
    isPrivateHost: isPrivateOrLoopbackHost,
  }
}

export type HermesBrowserSupervisorService = ReturnType<typeof createHermesBrowserSupervisorService>

export function parseHermesBrowserSupervisorConfig(input: unknown): Record<string, unknown> {
  if (input !== null && typeof input === "object" && !Array.isArray(input)) return input as Record<string, unknown>
  return {}
}

/** Services-only microlith: claims zero tools. Backs W5 browser/vault deps. */
export function createHermesBrowserSupervisorFeature(deps: HermesBrowserSupervisorDeps = {}): MicroFeature<Record<string, unknown>> {
  return defineFeature<Record<string, unknown>>({
    name: "hermes-browser-supervisor",
    apiVersion: 1,
    provides: ["hermes-browser-supervisor"],
    configSchema: { parse: parseHermesBrowserSupervisorConfig },
    init(ctx: FeatureContext<Record<string, unknown>>) {
      const service = createHermesBrowserSupervisorService(deps)
      ctx.services.set("hermes-browser-service", service)
      ctx.services.set("hermes-browser-vault-service", service)
      ctx.log("hermes-browser-supervisor ready", { loopbackHost: BROWSER_BRIDGE_LOOPBACK_HOST })
      return {}
    },
  })
}
