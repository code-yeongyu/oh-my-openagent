import { spawnSync } from "node:child_process"
import { request as httpRequest } from "node:http"
import { request as httpsRequest } from "node:https"
import { defineFeature, type MicroFeature } from "../kernel/micro-feature.ts"

// tmux: tools really spawn tmux (spawnSync, bounded by a timeout) when a tmux
// binary is present. Availability is probed lazily on each call, never at
// import time and never cached, so a missing binary reports honestly.
// openclaw: dispatch goes through an injected port. The default port POSTs
// the event as JSON via node:http/https to the endpoint from config. With no
// injected port and no configured endpoint, dispatch reports a disabled
// reason instead of pretending the event was queued somewhere.

export interface TmuxRunResult {
  stdout: string
  stderr?: string
  status?: number | null
  error?: string
}

export interface TmuxRunOptions {
  timeoutMs: number
}

export type TmuxRunner = (file: string, args: string[], options: TmuxRunOptions) => TmuxRunResult

export interface TmuxFeatureDeps {
  probe?: () => boolean
  run?: TmuxRunner
  timeoutMs?: number
}

export interface OpenclawConfig {
  enabled?: boolean
  endpoint?: string
  headers?: Record<string, string>
  timeoutMs?: number
}

export interface OpenclawDispatchRequest {
  endpoint: string
  event: unknown
  headers: Record<string, string>
  timeoutMs: number
}

export interface OpenclawDispatchOutcome {
  status?: number
  ok?: boolean
  error?: string
}

export type OpenclawDispatchPort = (
  request: OpenclawDispatchRequest,
) => Promise<OpenclawDispatchOutcome | void> | OpenclawDispatchOutcome | void

export interface OpenclawFeatureDeps {
  dispatch?: OpenclawDispatchPort
}

const DEFAULT_TMUX_TIMEOUT_MS = 5_000
const DEFAULT_OPENCLAW_TIMEOUT_MS = 10_000
const MAX_TMUX_OUTPUT_BYTES = 1024 * 1024

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function normalizeTimeout(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback
}

function strArg(args: Record<string, unknown>, key: string): string {
  const value = args[key]
  return typeof value === "string" ? value : ""
}

function isValidPane(pane: string): boolean {
  // A pane target is handed to tmux as a `-t` argument via spawnSync (no
  // shell), so the real risks are option injection (a leading `-` being
  // parsed as a flag) and embedded whitespace/control characters, which a
  // target like `session:window.pane` or `%12` never contains.
  return pane.length <= 200 && !pane.startsWith("-") && !/[\s\u0000-\u001f\u007f]/.test(pane)
}

function defaultProbe(timeoutMs: number): boolean {
  try {
    return spawnSync("tmux", ["-V"], { encoding: "utf8", timeout: Math.min(timeoutMs, 2000), maxBuffer: 65536 }).status === 0
  } catch {
    return false
  }
}

function defaultRun(file: string, args: string[], options: TmuxRunOptions): TmuxRunResult {
  try {
    const result = spawnSync(file, args, {
      encoding: "utf8",
      timeout: options.timeoutMs,
      maxBuffer: MAX_TMUX_OUTPUT_BYTES,
    })
    return {
      stdout: String(result.stdout ?? ""),
      stderr: String(result.stderr ?? ""),
      status: typeof result.status === "number" ? result.status : null,
      ...(result.error ? { error: result.error.message } : {}),
    }
  } catch (err) {
    return { stdout: "", stderr: "", status: null, error: errorMessage(err) }
  }
}

function runFailure(result: TmuxRunResult): string | undefined {
  if (result.error) return result.error
  // An injected runner may omit status entirely (legacy contract); treat only
  // an explicit null (killed/signalled, no exit code) or a nonzero code as
  // failure. spawnSync always reports a numeric status or null.
  if (result.status === undefined || result.status === 0) return undefined
  const stderr = result.stderr?.trim()
  if (result.status === null) return stderr ? `tmux terminated without an exit status: ${stderr}` : "tmux terminated without an exit status"
  return stderr ? `tmux exited ${result.status}: ${stderr}` : `tmux exited ${result.status}`
}

export function createTmuxFeature(deps: TmuxFeatureDeps = {}): MicroFeature {
  const timeoutMs = normalizeTimeout(deps.timeoutMs, DEFAULT_TMUX_TIMEOUT_MS)
  const probe = deps.probe ?? ((): boolean => defaultProbe(timeoutMs))
  const run = deps.run ?? defaultRun

  const available = (): boolean => {
    try {
      return probe() === true
    } catch {
      return false
    }
  }

  const invoke = (argv: string[]): TmuxRunResult => {
    try {
      return run("tmux", argv, { timeoutMs })
    } catch (err) {
      return { stdout: "", status: null, error: errorMessage(err) }
    }
  }

  const preparePane = (args: Record<string, unknown>): { pane: string } | { error: string } => {
    if (!available()) return { error: "tmux unavailable" }
    const pane = strArg(args, "pane")
    if (!pane) return { error: "pane required" }
    if (!isValidPane(pane)) return { error: `invalid pane: ${pane}` }
    return { pane }
  }

  return defineFeature({
    name: "tmux",
    apiVersion: 1,
    claims: { tools: ["tmux_status", "tmux_capture", "tmux_send"] },
    init() {
      return {
        tools: {
          tmux_status: {
            description: "Report whether a tmux binary is available on this host.",
            args: {},
            async execute() {
              return { available: available() }
            },
          },
          tmux_capture: {
            description: "Capture pane contents via tmux capture-pane -p -t <pane>.",
            args: { pane: { type: "string" } },
            async execute(args: Record<string, unknown>) {
              const prepared = preparePane(args)
              if ("error" in prepared) return prepared
              const result = invoke(["capture-pane", "-p", "-t", prepared.pane])
              const failure = runFailure(result)
              if (failure) return { error: failure, stdout: result.stdout }
              return { stdout: result.stdout }
            },
          },
          tmux_send: {
            description: "Send literal text to a tmux pane (send-keys -l), then press Enter.",
            args: { pane: { type: "string" }, text: { type: "string" } },
            async execute(args: Record<string, unknown>) {
              const prepared = preparePane(args)
              if ("error" in prepared) return prepared
              const text = strArg(args, "text")
              if (!text) return { error: "text required" }
              // `-l` makes the text literal: without it tmux parses a text
              // that happens to match a key name (e.g. "Enter", "C-c") as
              // that key instead of typing it. `--` stops a text starting
              // with `-` from being parsed as a send-keys flag. The Enter
              // press is a separate call because `-l` would make it literal.
              const literal = invoke(["send-keys", "-l", "-t", prepared.pane, "--", text])
              const literalFailure = runFailure(literal)
              if (literalFailure) return { error: literalFailure, stdout: literal.stdout }
              const enter = invoke(["send-keys", "-t", prepared.pane, "Enter"])
              const enterFailure = runFailure(enter)
              if (enterFailure) return { error: enterFailure, stdout: enter.stdout }
              return { stdout: enter.stdout, sent: true }
            },
          },
        },
      }
    },
  })
}

function stringHeaders(input: unknown): Record<string, string> {
  if (!isRecord(input)) return {}
  const headers: Record<string, string> = {}
  for (const [key, value] of Object.entries(input)) {
    if (typeof value === "string") headers[key] = value
  }
  return headers
}

function parseOpenclawConfig(input: unknown): OpenclawConfig {
  if (!isRecord(input)) return { enabled: false }
  const endpoint = typeof input["endpoint"] === "string" && input["endpoint"].trim() ? input["endpoint"].trim() : undefined
  return {
    enabled: input["enabled"] === true,
    ...(endpoint ? { endpoint } : {}),
    headers: stringHeaders(input["headers"]),
    timeoutMs: normalizeTimeout(input["timeoutMs"], DEFAULT_OPENCLAW_TIMEOUT_MS),
  }
}

function isHttpEndpoint(endpoint: string): boolean {
  try {
    const url = new URL(endpoint)
    return url.protocol === "http:" || url.protocol === "https:"
  } catch {
    return false
  }
}

async function postJsonEvent(request: OpenclawDispatchRequest): Promise<OpenclawDispatchOutcome> {
  const url = new URL(request.endpoint)
  const body = JSON.stringify(request.event ?? null)
  const transport = (url.protocol === "https:" ? httpsRequest : httpRequest) as typeof httpRequest
  return await new Promise<OpenclawDispatchOutcome>((resolve, reject) => {
    const req = transport(
      url,
      {
        method: "POST",
        timeout: request.timeoutMs,
        headers: {
          "content-type": "application/json",
          ...request.headers,
          "content-length": String(Buffer.byteLength(body)),
        },
      },
      (res) => {
        res.resume()
        res.on("end", () => resolve({ status: res.statusCode ?? 0 }))
        res.on("error", reject)
      },
    )
    req.on("timeout", () => req.destroy(new Error(`timed out after ${request.timeoutMs}ms`)))
    req.on("error", reject)
    req.end(body)
  })
}

export function createOpenclawFeature(deps: OpenclawFeatureDeps = {}): MicroFeature<OpenclawConfig> {
  const injectedPort = deps.dispatch
  return defineFeature({
    name: "openclaw",
    apiVersion: 1,
    configSchema: { parse: parseOpenclawConfig },
    claims: { tools: ["openclaw_dispatch"] },
    init(ctx) {
      return {
        tools: {
          openclaw_dispatch: {
            description:
              "Dispatch an outbound OpenClaw event: POSTs the event as JSON to the configured openclaw.endpoint (or the injected dispatch port).",
            args: { event: { type: "object" } },
            async execute(args: Record<string, unknown>) {
              const config: OpenclawConfig = ctx.config ?? {}
              if (config.enabled !== true) {
                const reason = "openclaw disabled: set openclaw.enabled=true to dispatch events"
                return { disabled: true, dispatched: false, reason, notice: reason }
              }
              const event = args["event"]
              if (event === undefined) return { error: "event required", dispatched: false }
              const endpoint = typeof config.endpoint === "string" ? config.endpoint.trim() : ""
              const port = injectedPort ?? (endpoint ? postJsonEvent : undefined)
              if (!port) {
                const reason = "openclaw dispatch disabled: no endpoint configured (set openclaw.endpoint)"
                return { disabled: true, dispatched: false, reason, notice: reason }
              }
              if (endpoint && !isHttpEndpoint(endpoint)) {
                return { error: `invalid openclaw endpoint: ${endpoint}`, dispatched: false }
              }
              try {
                const outcome: OpenclawDispatchOutcome = (await port({
                  endpoint,
                  event,
                  headers: stringHeaders(config.headers),
                  timeoutMs: normalizeTimeout(config.timeoutMs, DEFAULT_OPENCLAW_TIMEOUT_MS),
                })) ?? {}
                if (outcome.error) {
                  return {
                    error: outcome.error,
                    dispatched: false,
                    ...(typeof outcome.status === "number" ? { status: outcome.status } : {}),
                  }
                }
                if (outcome.ok === false || (typeof outcome.status === "number" && (outcome.status < 200 || outcome.status >= 300))) {
                  return {
                    error:
                      typeof outcome.status === "number" ? `openclaw dispatch failed with status ${outcome.status}` : "openclaw dispatch failed",
                    dispatched: false,
                    ...(typeof outcome.status === "number" ? { status: outcome.status } : {}),
                  }
                }
                return {
                  dispatched: true,
                  ...(typeof outcome.status === "number" ? { status: outcome.status } : {}),
                }
              } catch (err) {
                return { error: `openclaw dispatch failed: ${errorMessage(err)}`, dispatched: false }
              }
            },
          },
        },
      }
    },
  })
}
